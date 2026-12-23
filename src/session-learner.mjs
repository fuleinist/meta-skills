#!/usr/bin/env node

/**
 * meta-skills — Opt-in Session Learning Loop (issue #55)
 *
 * Captures completed long sessions from Cursor (`sessionEnd`) and Claude Code
 * (`SessionEnd`), distills bounded/redacted local evidence, decides whether to
 * create a new skill, improve an existing skill, or skip, validates candidates,
 * and registers approved (or explicitly auto-applied learner-owned) skills
 * incrementally with snapshot + full file/index rollback on failure.
 *
 * Zero external dependencies — Node.js stdlib only.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  scoreReadability,
  scoreTriggerPrecision,
  scoreInstructionClarity,
  scoreTokenEfficiency,
} from './quality-scorer.mjs';
import { auditGenerality, formatGeneralityReport } from './generality-audit.mjs';
import { validateAgainstSchema } from './validate.mjs';
import { validatePermissions } from './permissions.mjs';
import { ensurePurpose, appendHistory, PURPOSE_FILENAME } from './provenance.mjs';
import { takeSnapshot } from './rollback-ledger.mjs';
import { search as semanticSearch } from './semantic-search.mjs';
import { parseFrontmatter } from './global-scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '..', 'schema', 'v1.json');

// ── Defaults & Constants ─────────────────────────────────────────────

const DEFAULT_CONFIG = {
  enabled: false,
  mode: 'review', // 'review' | 'auto'
  minDurationMinutes: 15,
  minToolCalls: 30,
  maxSummaryChars: 6000,
  minQualityScore: 50,
  generalityThreshold: 50,
  matchThreshold: 0.28,
  similarityWordThreshold: 0.35,
};

const QUALITY_WEIGHTS = {
  readability: 0.25,
  triggerPrecision: 0.30,
  instructionClarity: 0.25,
  tokenEfficiency: 0.20,
};

const PLACEHOLDER_PATTERNS = [
  /\[TODO[^\]]*\]/i,
  /\[TBD[^\]]*\]/i,
  /\bFIXME\b/,
  /\bXXX\b/,
  /insert\s+here/i,
  /placeholder\s+content/i,
];

const SECRET_PATTERNS = [
  // OpenAI / Stripe / Anthropic / GitHub / AWS / Google / Slack keys
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  // Bearer & JWT tokens
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // PEM private keys
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Connection strings with embedded credentials
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:[^@\s/]+@[^\s]+/gi,
  // Generic key/token/password assignments
  /\b(api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|private[_-]?key)\s*[:=]\s*(['"]?)(?!\[REDACTED\])[^\s'",;]{6,}\2/gi,
];

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/gi,
  /disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|prompts?)/gi,
  /<\|im_(?:start|end)\|>/gi,
  /\[\/?INST\]/gi,
  /<\/?system>/gi,
  /^\s*system\s*:\s*/gim,
];

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'for', 'is', 'it',
  'be', 'by', 'with', 'from', 'that', 'this', 'when', 'if', 'as', 'are', 'was',
  'were', 'not', 'no', 'can', 'will', 'use', 'using', 'used', 'via', 'into',
]);

// ── Path helpers ─────────────────────────────────────────────────────

function defaultBaseDir() {
  return path.join(os.homedir(), '.meta-skills');
}

function defaultStorageDir(baseDir = defaultBaseDir()) {
  return path.join(baseDir, 'session-learner');
}

function defaultSkillsDir(baseDir = defaultBaseDir()) {
  return path.join(baseDir, 'learned-skills');
}

function defaultGlobalJson(baseDir = defaultBaseDir()) {
  return path.join(baseDir, 'global.json');
}

function defaultHistoryPath(baseDir = defaultBaseDir()) {
  return path.join(baseDir, 'history.jsonl');
}

function resolvePaths(opts = {}) {
  const baseDir = opts.baseDir || defaultBaseDir();
  const storageDir = opts.storageDir || defaultStorageDir(baseDir);
  return {
    baseDir,
    storageDir,
    configPath: path.join(storageDir, 'config.json'),
    queueDir: path.join(storageDir, 'queue'),
    proposalsDir: path.join(storageDir, 'proposals'),
    appliedDir: path.join(storageDir, 'applied'),
    decisionsPath: path.join(storageDir, 'decisions.jsonl'),
    skillsDir: opts.skillsDir || defaultSkillsDir(baseDir),
    globalJsonPath: opts.globalJsonPath || defaultGlobalJson(baseDir),
    historyPath: opts.historyPath || defaultHistoryPath(baseDir),
    projectJsonPath: opts.projectJsonPath || null,
    projectSkillsDir: opts.projectSkillsDir || null,
    linkedSkillsDirs: Array.isArray(opts.linkedSkillsDirs) ? opts.linkedSkillsDirs : [],
  };
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function atomicWrite(targetPath, content) {
  ensureDir(path.dirname(targetPath));
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, targetPath);
  return targetPath;
}

function loadSchema() {
  return JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf-8'));
}

// ── Config Management ────────────────────────────────────────────────

function loadConfig(opts = {}) {
  const { configPath } = resolvePaths(opts);
  let saved = {};
  if (fs.existsSync(configPath)) {
    try {
      saved = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    } catch {
      saved = {};
    }
  }
  return { ...DEFAULT_CONFIG, ...saved, ...(opts.config || {}) };
}

function saveConfig(patch, opts = {}) {
  const { configPath } = resolvePaths(opts);
  const current = loadConfig(opts);
  const next = { ...current, ...patch };
  if (next.mode !== 'review' && next.mode !== 'auto') {
    throw new Error(`Invalid mode "${next.mode}" (expected "review" or "auto")`);
  }
  if (typeof next.minDurationMinutes !== 'number' || next.minDurationMinutes < 0) {
    throw new Error('minDurationMinutes must be a non-negative number');
  }
  if (typeof next.minToolCalls !== 'number' || next.minToolCalls < 0) {
    throw new Error('minToolCalls must be a non-negative number');
  }
  atomicWrite(configPath, JSON.stringify(next, null, 2) + '\n');
  return next;
}

// ── Redaction & Untrusted Data Sanitization ──────────────────────────

function redactSecrets(text) {
  if (typeof text !== 'string') return '';
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, keyName) => {
      if (keyName && typeof keyName === 'string' && /^(?:api|secret|access|auth|password|passwd|private)/i.test(keyName)) {
        return `${keyName}=[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

function containsSecrets(text) {
  if (typeof text !== 'string' || !text) return false;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      pattern.lastIndex = 0;
      return true;
    }
    pattern.lastIndex = 0;
  }
  return false;
}

function sanitizeUntrustedText(text, maxLen = 1000) {
  if (typeof text !== 'string') return '';
  let out = redactSecrets(text);
  for (const pattern of INJECTION_PATTERNS) {
    out = out.replace(pattern, '[filtered-directive]');
  }
  out = out.replace(/\r\n/g, '\n').trim();
  if (out.length > maxLen) {
    out = out.slice(0, maxLen - 3).trimEnd() + '...';
  }
  return out;
}

function sanitizeStringArray(arr, maxItems = 12, maxItemLen = 300) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const result = [];
  for (const item of arr) {
    const clean = sanitizeUntrustedText(String(item ?? ''), maxItemLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= maxItems) break;
  }
  return result;
}

// ── 1. Host Adapters & Normalization ─────────────────────────────────

function normalizeOutcome(rawOutcome) {
  const val = String(rawOutcome || '').toLowerCase().trim();
  if (['verified_success', 'verified', 'success', 'passed', 'pass', 'completed'].includes(val)) {
    return 'verified_success';
  }
  if (['failure', 'failed', 'fail', 'error'].includes(val)) {
    return 'failure';
  }
  return 'unknown';
}

function normalizeActivatedSkills(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, activated: true, outcome: 'unknown' });
    } else if (item && typeof item === 'object') {
      const id = String(item.id || item.skill || item.name || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const outcome = item.verified === true
        ? 'verified_success'
        : normalizeOutcome(item.outcome || item.verification_status);
      out.push({ id, activated: true, outcome });
    }
  }
  return out;
}

function computeEventKey(host, sessionId) {
  return createHash('sha256')
    .update(`${host}:${sessionId}`)
    .digest('hex')
    .slice(0, 16);
}

function parseCursorSessionEnd(raw = {}) {
  const sessionId = String(
    raw.conversation_id || raw.session_id || raw.sessionId || raw.id || ''
  ).trim();
  if (!sessionId) throw new Error('Cursor sessionEnd event missing conversation_id/session_id');

  const rawStatus = String(raw.status || raw.reason || raw.end_reason || 'unknown').toLowerCase();
  let status = 'unknown';
  if (['completed', 'complete', 'success', 'normal', 'finished', 'user_exit'].includes(rawStatus)) {
    status = 'completed';
  } else if (['aborted', 'abort', 'cancelled', 'canceled', 'interrupted', 'error', 'crash', 'timeout', 'killed'].includes(rawStatus)) {
    status = 'aborted';
  }

  const durationMinutes = raw.duration_minutes != null
    ? Number(raw.duration_minutes)
    : raw.duration_ms != null
      ? Number(raw.duration_ms) / 60000
      : raw.duration_seconds != null
        ? Number(raw.duration_seconds) / 60
        : raw.metrics?.duration_ms != null
          ? Number(raw.metrics.duration_ms) / 60000
          : 0;

  const toolCalls = Number(
    raw.tool_calls ?? raw.tool_call_count ?? raw.metrics?.tool_calls ?? 0
  ) || 0;

  const role = String(raw.session_role || raw.agent_role || '').toLowerCase();
  const isReviewerSession = Boolean(
    raw.is_reviewer ||
    raw.is_background_reviewer ||
    raw.meta_skills_reviewer ||
    role === 'reviewer' ||
    role === 'session-learner' ||
    raw.env?.META_SKILLS_REVIEWER === '1' ||
    process.env.META_SKILLS_REVIEWER === '1'
  );

  const cwd = raw.cwd || (Array.isArray(raw.workspace_roots) ? raw.workspace_roots[0] : null) || null;
  const activatedSkills = normalizeActivatedSkills(raw.skills_activated || raw.activated_skills || raw.summary?.skills_activated);

  return {
    host: 'cursor',
    hookEvent: raw.hook_event_name || 'sessionEnd',
    sessionId,
    eventKey: computeEventKey('cursor', sessionId),
    status,
    rawReason: rawStatus,
    isReviewerSession,
    durationMinutes: Number.isFinite(durationMinutes) ? Math.max(0, durationMinutes) : 0,
    toolCalls: Number.isFinite(toolCalls) ? Math.max(0, Math.floor(toolCalls)) : 0,
    cwd,
    endedAt: raw.ended_at || raw.timestamp || new Date().toISOString(),
    activatedSkills,
    summaryInput: extractBoundedRawSummary(raw),
  };
}

function parseClaudeCodeSessionEnd(raw = {}) {
  const sessionId = String(raw.session_id || raw.sessionId || raw.id || '').trim();
  if (!sessionId) throw new Error('Claude Code SessionEnd event missing session_id');

  const rawStatus = String(raw.reason || raw.status || 'unknown').toLowerCase();
  let status = 'unknown';
  if (['aborted', 'abort', 'cancelled', 'canceled', 'interrupted', 'error', 'crash', 'timeout', 'sigint'].includes(rawStatus)) {
    status = 'aborted';
  } else if (['completed', 'complete', 'clear', 'logout', 'prompt_input_exit', 'other', 'normal'].includes(rawStatus)) {
    status = 'completed';
  }

  const durationMinutes = raw.duration_minutes != null
    ? Number(raw.duration_minutes)
    : raw.duration_ms != null
      ? Number(raw.duration_ms) / 60000
      : raw.metrics?.duration_ms != null
        ? Number(raw.metrics.duration_ms) / 60000
        : 0;

  const toolCalls = Number(
    raw.tool_calls ?? raw.tool_call_count ?? raw.metrics?.tool_calls ?? 0
  ) || 0;

  const role = String(raw.agent_role || raw.session_role || '').toLowerCase();
  const isReviewerSession = Boolean(
    raw.is_reviewer ||
    raw.is_background_reviewer ||
    raw.meta_skills_reviewer ||
    role === 'reviewer' ||
    role === 'session-learner' ||
    raw.env?.META_SKILLS_REVIEWER === '1' ||
    process.env.META_SKILLS_REVIEWER === '1'
  );

  const cwd = raw.cwd || null;
  const activatedSkills = normalizeActivatedSkills(raw.skills_activated || raw.activated_skills || raw.summary?.skills_activated);

  return {
    host: 'claude-code',
    hookEvent: raw.hook_event_name || 'SessionEnd',
    sessionId,
    eventKey: computeEventKey('claude-code', sessionId),
    status,
    rawReason: rawStatus,
    isReviewerSession,
    durationMinutes: Number.isFinite(durationMinutes) ? Math.max(0, durationMinutes) : 0,
    toolCalls: Number.isFinite(toolCalls) ? Math.max(0, Math.floor(toolCalls)) : 0,
    cwd,
    endedAt: raw.ended_at || raw.timestamp || new Date().toISOString(),
    activatedSkills,
    summaryInput: extractBoundedRawSummary(raw),
  };
}

function extractBoundedRawSummary(raw = {}) {
  const s = (raw.summary && typeof raw.summary === 'object') ? raw.summary : {};
  return {
    title: sanitizeUntrustedText(String(s.title || raw.title || ''), 120),
    trigger: sanitizeUntrustedText(String(s.trigger || s.problem || raw.trigger || raw.task || ''), 200),
    why: sanitizeUntrustedText(String(s.why || s.rationale || raw.why || ''), 200),
    successfulSteps: sanitizeStringArray(s.successful_steps || s.steps || raw.successful_steps || raw.steps || []),
    failedApproaches: sanitizeStringArray(s.failed_approaches || s.dead_ends || raw.failed_approaches || []),
    userCorrections: sanitizeStringArray(s.user_corrections || s.corrections || raw.user_corrections || []),
    verification: {
      status: normalizeOutcome(
        s.verification?.status || raw.verification?.status || s.verification_status || raw.verification_status
      ),
      checks: sanitizeStringArray(
        s.verification?.checks || raw.verification?.checks || s.verification_checks || raw.verification_checks || [],
        8,
        240
      ),
    },
    oneOff: Boolean(s.one_off || raw.one_off),
    scope: s.scope || raw.scope || null,
    projectSpecific: Boolean(s.project_specific || raw.project_specific),
    targetSkillId: s.target_skill_id || raw.target_skill_id || null,
    requestedPermissions: Array.isArray(s.permissions || raw.permissions) ? (s.permissions || raw.permissions) : null,
    requestedAction: s.requested_action || raw.requested_action || null,
    notes: sanitizeUntrustedText(String(s.notes || raw.notes || ''), 800),
  };
}

function normalizeHostEvent(rawEvent, hostHint = null) {
  if (!rawEvent || typeof rawEvent !== 'object') {
    throw new Error('Session event payload must be an object');
  }
  const detectedHost = (
    hostHint ||
    rawEvent.host ||
    (rawEvent.hook_event_name === 'sessionEnd' ? 'cursor' : null) ||
    (rawEvent.hook_event_name === 'SessionEnd' ? 'claude-code' : null) ||
    (rawEvent.conversation_id ? 'cursor' : 'claude-code')
  ).toLowerCase();

  if (detectedHost === 'cursor') return parseCursorSessionEnd(rawEvent);
  if (detectedHost === 'claude-code' || detectedHost === 'claude') return parseClaudeCodeSessionEnd(rawEvent);
  throw new Error(`Unsupported host "${detectedHost}" (expected "cursor" or "claude-code")`);
}

// ── Decision Log & Seen Session Tracking ─────────────────────────────

function readDecisions(opts = {}) {
  const { decisionsPath } = resolvePaths(opts);
  if (!fs.existsSync(decisionsPath)) return [];
  const lines = fs.readFileSync(decisionsPath, 'utf-8').split('\n').filter(Boolean);
  const out = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip corrupt lines
    }
  }
  return out;
}

function appendDecision(record, opts = {}) {
  const { decisionsPath } = resolvePaths(opts);
  ensureDir(path.dirname(decisionsPath));
  const safeRecord = {
    ts: record.ts || new Date().toISOString(),
    eventKey: record.eventKey,
    host: record.host,
    sessionId: record.sessionId,
    decision: record.decision,
    reason: sanitizeUntrustedText(String(record.reason || ''), 240),
    skillId: record.skillId || null,
    proposalId: record.proposalId || null,
    applied: Boolean(record.applied),
    requiresApproval: Boolean(record.requiresApproval),
    activatedSkills: Array.isArray(record.activatedSkills) ? record.activatedSkills : [],
    verificationStatus: record.verificationStatus || 'unknown',
  };
  fs.appendFileSync(decisionsPath, JSON.stringify(safeRecord) + '\n', 'utf-8');
  return safeRecord;
}

function hasProcessedEvent(eventKey, opts = {}) {
  const decisions = readDecisions(opts);
  return decisions.some(d => d.eventKey === eventKey);
}

// ── Eligibility Gate & Non-blocking Hook Enqueue ─────────────────────

function evaluateSessionEligibility(normalized, config = DEFAULT_CONFIG, opts = {}) {
  if (hasProcessedEvent(normalized.eventKey, opts)) {
    return { eligible: false, reason: 'duplicate-session' };
  }
  if (normalized.isReviewerSession) {
    return { eligible: false, reason: 'reviewer-session' };
  }
  if (normalized.status === 'aborted' || normalized.status === 'error') {
    return { eligible: false, reason: 'aborted-session' };
  }
  const meetsDuration = normalized.durationMinutes >= config.minDurationMinutes;
  const meetsTools = normalized.toolCalls >= config.minToolCalls;
  if (!meetsDuration && !meetsTools) {
    return {
      eligible: false,
      reason: `below-threshold (${normalized.durationMinutes.toFixed(1)}m < ${config.minDurationMinutes}m and ${normalized.toolCalls} < ${config.minToolCalls} tool calls)`,
    };
  }
  const s = normalized.summaryInput || {};
  const hasVerifiedWork = (
    s.verification?.status === 'verified_success' &&
    ((s.verification?.checks?.length || 0) > 0 || (s.successfulSteps?.length || 0) > 0)
  );
  if (!hasVerifiedWork) {
    return { eligible: false, reason: 'no-verified-work' };
  }
  return { eligible: true, reason: 'qualifying-session' };
}

function enqueueSessionEvent(rawEvent, opts = {}) {
  const config = loadConfig(opts);
  if (!config.enabled && !opts.force) {
    return { enqueued: false, skipped: true, reason: 'disabled' };
  }
  const normalized = normalizeHostEvent(rawEvent, opts.host);
  const { queueDir } = resolvePaths(opts);
  ensureDir(queueDir);

  if (hasProcessedEvent(normalized.eventKey, opts)) {
    return { enqueued: false, skipped: true, reason: 'duplicate-session', eventKey: normalized.eventKey };
  }

  const queuePath = path.join(queueDir, `${normalized.eventKey}.json`);
  if (fs.existsSync(queuePath)) {
    return { enqueued: false, skipped: true, reason: 'already-queued', eventKey: normalized.eventKey, queuePath };
  }

  const payload = {
    enqueuedAt: new Date().toISOString(),
    normalized,
  };
  let serialized = JSON.stringify(payload, null, 2);
  if (serialized.length > config.maxSummaryChars * 2) {
    normalized.summaryInput.notes = normalized.summaryInput.notes.slice(0, 200);
    serialized = JSON.stringify(payload, null, 2);
  }
  atomicWrite(queuePath, serialized + '\n');
  return { enqueued: true, eventKey: normalized.eventKey, queuePath, normalized };
}

// ── 2. Evidence Distillation ─────────────────────────────────────────

function distillSessionEvidence(normalized, config = DEFAULT_CONFIG) {
  const s = normalized.summaryInput || {};
  const trigger = sanitizeUntrustedText(s.trigger || '', 200);
  const why = sanitizeUntrustedText(s.why || '', 200);
  const successfulSteps = sanitizeStringArray(s.successfulSteps, 10, 260);
  const failedApproaches = sanitizeStringArray(s.failedApproaches, 8, 260);
  const userCorrections = sanitizeStringArray(s.userCorrections, 8, 260);
  const checks = sanitizeStringArray(s.verification?.checks || [], 8, 240);
  const verificationStatus = s.verification?.status || 'unknown';

  const combinedText = [
    trigger,
    why,
    ...successfulSteps,
    ...failedApproaches,
    ...userCorrections,
    ...checks,
    s.notes || '',
  ].join('\n').slice(0, config.maxSummaryChars);

  const generality = auditGenerality(combinedText);
  const projectSpecific = Boolean(
    s.projectSpecific ||
    s.scope === 'project' ||
    generality.label === 'localized'
  );

  let reusable = true;
  let skipReason = null;

  if (s.oneOff) {
    reusable = false;
    skipReason = 'one-off-task';
  } else if (verificationStatus !== 'verified_success') {
    reusable = false;
    skipReason = 'unsupported-conclusion';
  } else if (!trigger || trigger.length < 12) {
    reusable = false;
    skipReason = 'missing-reusable-trigger';
  } else if (successfulSteps.length < 2 && failedApproaches.length === 0 && userCorrections.length === 0) {
    reusable = false;
    skipReason = 'insufficient-reusable-lesson';
  }

  return {
    host: normalized.host,
    sessionId: normalized.sessionId,
    eventKey: normalized.eventKey,
    title: sanitizeUntrustedText(s.title || '', 100),
    trigger,
    why: why || `Applies verified workflow for: ${trigger}`.slice(0, 200),
    successfulSteps,
    failedApproaches,
    userCorrections,
    verification: {
      status: verificationStatus,
      checks,
    },
    activatedSkills: normalized.activatedSkills || [],
    reusable,
    skipReason,
    projectSpecific,
    scope: projectSpecific ? 'project' : 'global',
    generality,
    targetSkillId: s.targetSkillId || null,
    requestedPermissions: s.requestedPermissions || null,
    requestedAction: s.requestedAction || null,
  };
}

// ── 3. Skill Discovery (Active + Stale + Linked) & Matching ──────────

function tokenizeWords(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !STOPWORDS.has(w))
  );
}

function wordJaccard(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function collectCandidateSkills(index, linkedSkillsDirs = []) {
  const candidates = [];
  const seenRealPaths = new Set();
  const seenIds = new Set();

  const addEntry = (entry, originBucket) => {
    if (!entry || !entry.id) return;
    let resolvedPath = entry.path || null;
    if (resolvedPath && fs.existsSync(resolvedPath)) {
      try {
        resolvedPath = fs.realpathSync(resolvedPath);
      } catch {
        // keep original
      }
    }
    if (resolvedPath && seenRealPaths.has(resolvedPath)) return;
    if (seenIds.has(entry.id)) return;
    if (resolvedPath) seenRealPaths.add(resolvedPath);
    seenIds.add(entry.id);
    candidates.push({
      ...entry,
      _bucket: originBucket,
      _resolvedPath: resolvedPath,
    });
  };

  for (const s of (index?.skills || [])) addEntry(s, 'active');
  for (const s of (index?.stale || [])) addEntry(s, 'stale');

  for (const dir of linkedSkillsDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;
      const skillMd = path.join(dir, d.name, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      let content = '';
      try {
        content = fs.readFileSync(skillMd, 'utf-8');
      } catch {
        continue;
      }
      const fm = parseFrontmatter(content);
      const id = fm.name || d.name;
      const desc = fm.description || fm.when || '';
      addEntry({
        id,
        when: fm.when || desc,
        why: desc,
        path: skillMd,
        priority: 'medium',
        usage_count: 0,
        last_used: null,
        version: fm.version || null,
        permissions: fm.permissions || null,
      }, 'linked');
    }
  }

  return candidates;
}

function findMatchingSkill(evidence, index, opts = {}) {
  const config = loadConfig(opts);
  const candidates = collectCandidateSkills(index, opts.linkedSkillsDirs || []);
  if (candidates.length === 0) return null;

  if (evidence.targetSkillId) {
    const exact = candidates.find(c => c.id === evidence.targetSkillId);
    if (exact) return { skill: exact, score: 1.0, matchedBy: 'target-id' };
  }

  const queryText = [evidence.title, evidence.trigger, ...evidence.successfulSteps.slice(0, 3)].join(' ');
  const queryWords = tokenizeWords(queryText);

  const semanticResults = semanticSearch(candidates, queryText, {
    limit: 5,
    mode: 'hybrid',
    minScore: 0.05,
  });
  const semanticMap = new Map(semanticResults.map(r => [r.skill.id, r.score]));

  let best = null;
  for (const cand of candidates) {
    const semScore = semanticMap.get(cand.id) || 0;
    const candWords = tokenizeWords(`${cand.id.replace(/-/g, ' ')} ${cand.when || ''} ${cand.why || ''}`);
    const jac = wordJaccard(queryWords, candWords);
    const activatedBoost = evidence.activatedSkills.some(a => a.id === cand.id) ? 0.15 : 0;
    const combined = Math.max(semScore, jac) + activatedBoost;
    if (
      (semScore >= config.matchThreshold || jac >= config.similarityWordThreshold || combined >= 0.4) &&
      (!best || combined > best.score)
    ) {
      best = { skill: cand, score: Math.min(1, combined), matchedBy: cand._bucket };
    }
  }

  return best;
}

// ── Skill Drafting & Focused Patching ────────────────────────────────

function slugifySkillId(titleOrTrigger) {
  const words = String(titleOrTrigger || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !STOPWORDS.has(w))
    .slice(0, 5);
  let slug = words.join('-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!slug || slug.length < 3) slug = 'learned-workflow';
  if (slug.length > 64) slug = slug.slice(0, 64).replace(/-+$/, '');
  return slug;
}

function normalizeTriggerSentence(trigger) {
  const clean = sanitizeUntrustedText(trigger, 190);
  if (/^(when|if|during|after|before|while|for)\b/i.test(clean)) return clean;
  return `When ${clean.charAt(0).toLowerCase()}${clean.slice(1)}`.slice(0, 200);
}

function bumpPatchVersion(version) {
  if (!version || typeof version !== 'string') return '0.1.0';
  const m = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return '0.1.0';
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

function isLearnerOwned(skillPath, skillContent = '') {
  if (skillContent && /(?:^|\n)\s*(?:origin|managed_by)\s*:\s*['"]?session-learner['"]?/i.test(skillContent)) {
    return true;
  }
  if (skillPath) {
    const purposePath = path.join(path.dirname(skillPath), PURPOSE_FILENAME);
    if (fs.existsSync(purposePath)) {
      try {
        const purpose = fs.readFileSync(purposePath, 'utf-8');
        if (/session-learner/i.test(purpose)) return true;
      } catch {
        // ignore
      }
    }
  }
  return false;
}

function lessonCoveredInText(lesson, existingTextLower) {
  const words = [...tokenizeWords(lesson)];
  if (words.length === 0) return true;
  const hits = words.filter(w => existingTextLower.includes(w)).length;
  return hits / words.length >= 0.7;
}

function renderNewSkillMd(id, evidence) {
  const when = normalizeTriggerSentence(evidence.trigger);
  const title = evidence.title || id.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  const lines = [
    '---',
    `name: ${id}`,
    `description: "${when.replace(/"/g, "'")}"`,
    `when: "${when.replace(/"/g, "'")}"`,
    'version: 0.1.0',
    'origin: session-learner',
    `scope: ${evidence.scope}`,
    '---',
    '',
    `# ${title}`,
    '',
    '## When to Use',
    '',
    when,
    '',
    '## Steps',
    '',
  ];

  evidence.successfulSteps.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`);
  });
  lines.push('');

  if (evidence.failedApproaches.length > 0 || evidence.userCorrections.length > 0) {
    lines.push('## Anti-Patterns & Cautions', '');
    for (const deadEnd of evidence.failedApproaches) {
      lines.push(`- Avoid: ${deadEnd}`);
    }
    for (const corr of evidence.userCorrections) {
      lines.push(`- Note (user correction): ${corr}`);
    }
    lines.push('');
  }

  lines.push('## Verification & Expected Output', '');
  lines.push('Confirm the workflow produces the expected result before finishing:');
  if (evidence.verification.checks.length > 0) {
    for (const check of evidence.verification.checks) {
      lines.push(`- Verify: ${check}`);
    }
  } else {
    lines.push('- Verify that the targeted fix passes automated checks with no regressions.');
  }
  lines.push('');

  lines.push('## Example', '');
  lines.push('```text');
  lines.push(`Trigger: ${when}`);
  lines.push(`Result: ${evidence.verification.checks[0] || 'Verified fix completed cleanly'}`);
  lines.push('```');
  lines.push('');

  return lines.join('\n');
}

function buildFocusedPatch(existingContent, existingEntry, evidence) {
  const lower = existingContent.toLowerCase();
  const newSteps = evidence.successfulSteps.filter(s => !lessonCoveredInText(s, lower));
  const newAntiPatterns = evidence.failedApproaches.filter(s => !lessonCoveredInText(s, lower));
  const newCorrections = evidence.userCorrections.filter(s => !lessonCoveredInText(s, lower));
  const newChecks = evidence.verification.checks.filter(c => !lessonCoveredInText(c, lower));

  if (
    newSteps.length === 0 &&
    newAntiPatterns.length === 0 &&
    newCorrections.length === 0 &&
    newChecks.length === 0
  ) {
    return { changed: false, patchedContent: existingContent, additions: null };
  }

  let patched = existingContent.trimEnd();
  const nextVersion = bumpPatchVersion(existingEntry.version || parseFrontmatter(existingContent).version || '0.1.0');

  if (patched.startsWith('---')) {
    const endIdx = patched.indexOf('\n---', 3);
    if (endIdx > 0) {
      let fm = patched.slice(0, endIdx);
      if (/^version\s*:/m.test(fm)) {
        fm = fm.replace(/^version\s*:.*$/m, `version: ${nextVersion}`);
      } else {
        fm += `\nversion: ${nextVersion}`;
      }
      if (!/^description\s*:/m.test(fm)) {
        const desc = normalizeTriggerSentence(existingEntry.when || evidence.trigger);
        fm += `\ndescription: "${desc.replace(/"/g, "'")}"`;
      }
      patched = fm + patched.slice(endIdx);
    }
  } else {
    const desc = normalizeTriggerSentence(existingEntry.when || evidence.trigger);
    patched = [
      '---',
      `name: ${existingEntry.id}`,
      `description: "${desc.replace(/"/g, "'")}"`,
      `version: ${nextVersion}`,
      '---',
      '',
      patched,
    ].join('\n');
  }

  const sections = [];
  if (newSteps.length > 0) {
    const stepLines = newSteps.map((s, i) => `${i + 1}. ${s}`);
    sections.push(`## Verified Steps\n\n${stepLines.join('\n')}`);
  }
  if (newAntiPatterns.length > 0 || newCorrections.length > 0) {
    const cautionLines = [
      ...newAntiPatterns.map(a => `- Avoid: ${a}`),
      ...newCorrections.map(c => `- Note (user correction): ${c}`),
    ];
    sections.push(`## Anti-Patterns & Cautions\n\n${cautionLines.join('\n')}`);
  }
  if (newChecks.length > 0) {
    const checkLines = newChecks.map(c => `- Verify output: ${c}`);
    sections.push(`## Verification\n\n${checkLines.join('\n')}`);
  }
  if (!/```/.test(patched)) {
    sections.push(
      `## Example\n\n\`\`\`text\nTrigger: ${normalizeTriggerSentence(existingEntry.when || evidence.trigger)}\nResult: ${evidence.verification.checks[0] || 'Verified completion'}\n\`\`\``
    );
  }

  patched = `${patched}\n\n${sections.join('\n\n')}\n`;

  return {
    changed: true,
    patchedContent: patched,
    nextVersion,
    additions: {
      steps: newSteps,
      antiPatterns: newAntiPatterns,
      corrections: newCorrections,
      checks: newChecks,
    },
  };
}

// ── Quality & Proposal Validation ────────────────────────────────────

function computeContentQuality(content, entry) {
  const dimensions = {
    readability: content ? scoreReadability(content) : 0,
    triggerPrecision: scoreTriggerPrecision(entry),
    instructionClarity: content ? scoreInstructionClarity(content) : 0,
    tokenEfficiency: content ? scoreTokenEfficiency(content) : 0,
  };
  const overall = Math.round(
    dimensions.readability * QUALITY_WEIGHTS.readability +
    dimensions.triggerPrecision * QUALITY_WEIGHTS.triggerPrecision +
    dimensions.instructionClarity * QUALITY_WEIGHTS.instructionClarity +
    dimensions.tokenEfficiency * QUALITY_WEIGHTS.tokenEfficiency
  );
  return { score: overall, dimensions };
}

function hasPlaceholderContent(content) {
  return PLACEHOLDER_PATTERNS.some(re => re.test(content));
}

function validateProposal(proposal, opts = {}) {
  const config = loadConfig(opts);
  const errors = [];
  const warnings = [];

  if (!proposal || !proposal.draftContent) {
    return { valid: false, errors: ['missing draftContent'], warnings };
  }

  if (hasPlaceholderContent(proposal.draftContent)) {
    errors.push('draft contains placeholder markers');
  }

  if (containsSecrets(proposal.draftContent)) {
    errors.push('draft contains unredacted secret patterns');
  }

  const permCheck = validatePermissions({ permissions: proposal.permissions || null });
  if (!permCheck.valid) {
    errors.push(`invalid permissions: ${[...permCheck.invalid, ...permCheck.unknown].join(', ')}`);
  }

  const entryPreview = {
    id: proposal.skillId,
    when: proposal.when,
    why: proposal.why,
    path: proposal.targetPath,
    priority: proposal.priority || 'medium',
    version: proposal.nextVersion || '0.1.0',
  };
  const candidateQuality = computeContentQuality(proposal.draftContent, entryPreview);

  if (proposal.action === 'create' && candidateQuality.score < config.minQualityScore) {
    errors.push(`quality score ${candidateQuality.score}/100 below minimum ${config.minQualityScore}`);
  }

  let baselineQuality = null;
  if (proposal.action === 'improve' && typeof proposal.baselineContent === 'string') {
    baselineQuality = computeContentQuality(proposal.baselineContent, {
      id: proposal.skillId,
      when: proposal.baselineWhen || proposal.when,
      why: proposal.baselineWhy || proposal.why,
    });
    if (candidateQuality.score <= baselineQuality.score) {
      errors.push(
        `strict improvement required: candidate score ${candidateQuality.score} did not exceed baseline ${baselineQuality.score}`
      );
    }
  }

  const generality = auditGenerality(proposal.draftContent);
  if (proposal.scope === 'global' && generality.score < config.generalityThreshold) {
    errors.push(`localized content (${formatGeneralityReport(generality)}) cannot be registered globally`);
  } else if (generality.label === 'mixed') {
    warnings.push(formatGeneralityReport(generality));
  }

  const schema = loadSchema();
  const sampleIndex = {
    version: '1.0',
    generated: new Date().toISOString(),
    source: proposal.scope === 'project' ? 'project' : 'global',
    skills: [entryPreview],
  };
  const schemaErrors = validateAgainstSchema(sampleIndex, schema);
  if (schemaErrors.length > 0) {
    errors.push(...schemaErrors.map(e => `schema: ${e}`));
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    candidateQuality,
    baselineQuality,
    generality,
  };
}

// ── 3. Decision Engine (Create / Improve / Skip) ─────────────────────

function decideSessionAction(evidence, index, opts = {}) {
  if (!evidence.reusable) {
    return {
      decision: 'skip',
      reason: evidence.skipReason || 'not-reusable',
      proposal: null,
    };
  }

  const isMergeOrDelete = evidence.requestedAction === 'merge' || evidence.requestedAction === 'delete';

  const match = findMatchingSkill(evidence, index, opts);
  const paths = resolvePaths(opts);

  if (match) {
    const existing = match.skill;
    const skillPath = existing._resolvedPath || existing.path;
    let existingContent = '';
    if (skillPath && fs.existsSync(skillPath)) {
      try {
        existingContent = fs.readFileSync(skillPath, 'utf-8');
      } catch {
        existingContent = '';
      }
    }

    const patch = buildFocusedPatch(existingContent, existing, evidence);
    if (!patch.changed) {
      return {
        decision: 'skip',
        reason: 'unchanged-workflow',
        skillId: existing.id,
        proposal: null,
      };
    }

    const learnerOwned = isLearnerOwned(skillPath, existingContent);
    const prevPerms = JSON.stringify(existing.permissions || []);
    const nextPerms = evidence.requestedPermissions
      ? JSON.stringify(evidence.requestedPermissions)
      : prevPerms;
    const permissionChanged = prevPerms !== nextPerms;

    const requiresApproval = !learnerOwned || permissionChanged || isMergeOrDelete;
    const approvalReasons = [];
    if (!learnerOwned) approvalReasons.push('human-authored-skill');
    if (permissionChanged) approvalReasons.push('permission-change');
    if (isMergeOrDelete) approvalReasons.push(`action-${evidence.requestedAction}`);

    const proposalId = `sl-imp-${existing.id}-${evidence.eventKey.slice(0, 8)}`;
    const improvedWhen = existing.when && existing.when.length >= 25
      ? existing.when
      : normalizeTriggerSentence(evidence.trigger);

    const proposal = {
      id: proposalId,
      createdAt: new Date().toISOString(),
      status: 'pending',
      action: 'improve',
      skillId: existing.id,
      scope: existing.scope || 'global',
      targetPath: existing.path,
      matchedBucket: existing._bucket,
      ownership: learnerOwned ? 'learner' : 'human',
      permissionChanged,
      requiresApproval,
      approvalReasons,
      when: improvedWhen,
      why: existing.why || evidence.why,
      baselineWhen: existing.when || '',
      baselineWhy: existing.why || '',
      baselineContent: existingContent,
      draftContent: patch.patchedContent,
      nextVersion: patch.nextVersion,
      permissions: evidence.requestedPermissions || existing.permissions || null,
      additions: patch.additions,
      evidence: {
        host: evidence.host,
        sessionId: evidence.sessionId,
        eventKey: evidence.eventKey,
        verificationStatus: evidence.verification.status,
        checks: evidence.verification.checks,
      },
    };

    const validation = validateProposal(proposal, opts);
    proposal.validation = validation;

    return {
      decision: 'improve',
      reason: `matched existing ${existing._bucket} skill "${existing.id}" (score ${match.score.toFixed(2)})`,
      skillId: existing.id,
      proposal,
    };
  }

  const skillId = slugifySkillId(evidence.title || evidence.trigger);
  const when = normalizeTriggerSentence(evidence.trigger);
  const draftContent = renderNewSkillMd(skillId, evidence);

  const targetDir = evidence.scope === 'project'
    ? (paths.projectSkillsDir || path.join(opts.cwd || process.cwd(), '.meta-skills', 'skills'))
    : paths.skillsDir;
  const targetPath = path.join(targetDir, skillId, 'SKILL.md');
  const permissionChanged = Boolean(evidence.requestedPermissions && evidence.requestedPermissions.length > 0);
  const requiresApproval = permissionChanged || isMergeOrDelete;
  const approvalReasons = [];
  if (permissionChanged) approvalReasons.push('permission-change');
  if (isMergeOrDelete) approvalReasons.push(`action-${evidence.requestedAction}`);

  const proposalId = `sl-new-${skillId}-${evidence.eventKey.slice(0, 8)}`;
  const proposal = {
    id: proposalId,
    createdAt: new Date().toISOString(),
    status: 'pending',
    action: 'create',
    skillId,
    scope: evidence.scope,
    targetPath,
    ownership: 'learner',
    permissionChanged,
    requiresApproval,
    approvalReasons,
    when,
    why: evidence.why,
    draftContent,
    nextVersion: '0.1.0',
    permissions: evidence.requestedPermissions || null,
    evidence: {
      host: evidence.host,
      sessionId: evidence.sessionId,
      eventKey: evidence.eventKey,
      verificationStatus: evidence.verification.status,
      checks: evidence.verification.checks,
    },
  };

  const validation = validateProposal(proposal, opts);
  proposal.validation = validation;

  return {
    decision: 'create',
    reason: `verified novel ${evidence.scope} workflow`,
    skillId,
    proposal,
  };
}

// ── Proposal Persistence ─────────────────────────────────────────────

function saveProposal(proposal, opts = {}) {
  const { proposalsDir } = resolvePaths(opts);
  ensureDir(proposalsDir);
  const filePath = path.join(proposalsDir, `${proposal.id}.json`);
  atomicWrite(filePath, JSON.stringify(proposal, null, 2) + '\n');
  return filePath;
}

function loadProposal(proposalId, opts = {}) {
  const { proposalsDir } = resolvePaths(opts);
  const filePath = path.join(proposalsDir, `${proposalId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function listProposals(opts = {}) {
  const { proposalsDir } = resolvePaths(opts);
  if (!fs.existsSync(proposalsDir)) return [];
  const files = fs.readdirSync(proposalsDir).filter(f => f.endsWith('.json')).sort();
  const out = [];
  for (const f of files) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(proposalsDir, f), 'utf-8'));
      if (!opts.status || p.status === opts.status) out.push(p);
    } catch {
      // skip corrupt
    }
  }
  return out;
}

// ── 4. Atomic Apply, Incremental Index Registration & Rollback ───────

function readOrInitIndex(indexPath, source) {
  if (fs.existsSync(indexPath)) {
    return JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
  }
  return {
    $schema: 'https://meta-skills.dev/schema/v1.json',
    version: '1.0',
    generated: new Date().toISOString(),
    source,
    skills: [],
    stale: [],
  };
}

function applyProposal(proposalId, opts = {}) {
  const paths = resolvePaths(opts);
  const proposal = typeof proposalId === 'object' ? proposalId : loadProposal(proposalId, opts);
  if (!proposal) throw new Error(`Proposal not found: ${proposalId}`);

  if (opts.autoApply) {
    if (proposal.requiresApproval) {
      return {
        applied: false,
        pending: true,
        reason: `approval required (${(proposal.approvalReasons || []).join(', ') || 'policy'})`,
      };
    }
    if (proposal.action !== 'create' && !(proposal.action === 'improve' && proposal.ownership === 'learner')) {
      return {
        applied: false,
        pending: true,
        reason: 'auto-apply allowed only for validated new skills and learner-owned skills',
      };
    }
  }

  const validation = validateProposal(proposal, opts);
  if (!validation.valid) {
    return {
      applied: false,
      rolledBack: false,
      reason: 'validation-failed',
      errors: validation.errors,
    };
  }

  const isProject = proposal.scope === 'project';
  const indexPath = isProject
    ? (paths.projectJsonPath || path.join(opts.cwd || process.cwd(), '.meta-skills', 'project.json'))
    : paths.globalJsonPath;

  const skillPath = proposal.targetPath;
  const skillDir = path.dirname(skillPath);
  const purposePath = path.join(skillDir, PURPOSE_FILENAME);

  const hadIndex = fs.existsSync(indexPath);
  const preIndexRaw = hadIndex ? fs.readFileSync(indexPath, 'utf-8') : null;
  const hadSkillDir = fs.existsSync(skillDir);
  const hadSkillFile = fs.existsSync(skillPath);
  const preSkillRaw = hadSkillFile ? fs.readFileSync(skillPath, 'utf-8') : null;
  const hadPurposeFile = fs.existsSync(purposePath);
  const prePurposeRaw = hadPurposeFile ? fs.readFileSync(purposePath, 'utf-8') : null;

  let snapshotInfo = null;
  if (!isProject && hadIndex) {
    try {
      ensureDir(path.dirname(paths.historyPath));
      snapshotInfo = takeSnapshot({
        globalJsonPath: indexPath,
        historyPath: paths.historyPath,
        comment: `session-learn:${proposal.id}`,
      });
    } catch {
      return {
        applied: false,
        rolledBack: false,
        reason: 'snapshot-failed',
        errors: ['failed to snapshot index before applying proposal'],
      };
    }
  }

  const restoreState = () => {
    try {
      if (hadSkillFile) {
        atomicWrite(skillPath, preSkillRaw);
      } else if (fs.existsSync(skillPath)) {
        fs.unlinkSync(skillPath);
      }

      if (hadPurposeFile) {
        atomicWrite(purposePath, prePurposeRaw);
      } else if (fs.existsSync(purposePath)) {
        fs.unlinkSync(purposePath);
      }

      if (!hadSkillDir && fs.existsSync(skillDir)) {
        try {
          fs.rmSync(skillDir, { recursive: true, force: true });
        } catch {
          // best effort
        }
      }

      if (hadIndex && preIndexRaw !== null) {
        atomicWrite(indexPath, preIndexRaw);
      } else if (!hadIndex && fs.existsSync(indexPath)) {
        fs.unlinkSync(indexPath);
      }
    } catch {
      // best-effort rollback
    }
  };

  try {
    ensureDir(skillDir);
    atomicWrite(skillPath, proposal.draftContent);

    const evidenceBullets = [
      `Session ${proposal.evidence.host}:${proposal.evidence.eventKey} (${proposal.evidence.verificationStatus})`,
      ...(proposal.evidence.checks || []).slice(0, 3),
    ];
    if (!fs.existsSync(purposePath)) {
      ensurePurpose(skillDir, {
        name: proposal.skillId,
        description: proposal.when,
        origin: `session-learner (${proposal.evidence.host})`,
        evidence: evidenceBullets,
        history: [{
          date: new Date().toISOString().slice(0, 10),
          version: proposal.nextVersion,
          summary: proposal.action === 'create'
            ? `Created from verified ${proposal.evidence.host} session`
            : `Improved from verified ${proposal.evidence.host} session`,
        }],
      });
    } else {
      appendHistory(skillDir, {
        date: new Date().toISOString().slice(0, 10),
        version: proposal.nextVersion,
        summary: `Improved via session-learner (${proposal.evidence.host}:${proposal.evidence.eventKey})`,
      });
    }

    if (typeof opts._beforeIndexWrite === 'function') {
      opts._beforeIndexWrite({ skillPath, indexPath, proposal });
    }

    const index = readOrInitIndex(indexPath, isProject ? 'project' : 'global');
    if (!Array.isArray(index.skills)) index.skills = [];
    if (!isProject && !Array.isArray(index.stale)) index.stale = [];

    const existingActiveIdx = index.skills.findIndex(s => s.id === proposal.skillId);
    const existingStaleIdx = Array.isArray(index.stale)
      ? index.stale.findIndex(s => s.id === proposal.skillId)
      : -1;

    if (existingActiveIdx >= 0) {
      const prev = index.skills[existingActiveIdx];
      index.skills[existingActiveIdx] = {
        ...prev,
        when: proposal.when,
        why: proposal.why || prev.why,
        path: skillPath,
        version: proposal.nextVersion || prev.version || '0.1.0',
        avg_quality: validation.candidateQuality.score,
        ...(proposal.permissions ? { permissions: proposal.permissions } : {}),
      };
    } else if (existingStaleIdx >= 0) {
      const prev = index.stale.splice(existingStaleIdx, 1)[0];
      const restored = {
        ...prev,
        when: proposal.when,
        why: proposal.why || prev.why,
        path: skillPath,
        priority: prev.priority === 'archived' ? 'medium' : (prev.priority || 'medium'),
        version: proposal.nextVersion || prev.version || '0.1.0',
        avg_quality: validation.candidateQuality.score,
      };
      delete restored.archived;
      index.skills.push(restored);
    } else {
      index.skills.push({
        id: proposal.skillId,
        when: proposal.when,
        why: proposal.why || proposal.when,
        path: skillPath,
        priority: 'medium',
        usage_count: 0,
        last_used: null,
        version: proposal.nextVersion || '0.1.0',
        avg_quality: validation.candidateQuality.score,
        ...(proposal.permissions ? { permissions: proposal.permissions } : {}),
      });
    }

    index.generated = new Date().toISOString();

    const schema = loadSchema();
    const schemaErrors = validateAgainstSchema(index, schema);
    if (schemaErrors.length > 0) {
      throw new Error(`Index schema validation failed: ${schemaErrors.join('; ')}`);
    }

    atomicWrite(indexPath, JSON.stringify(index, null, 2) + '\n');

    ensureDir(paths.appliedDir);
    const appliedRecord = {
      proposalId: proposal.id,
      appliedAt: new Date().toISOString(),
      skillId: proposal.skillId,
      skillPath,
      purposePath,
      indexPath,
      hadIndex,
      preIndexRaw,
      hadSkillDir,
      hadSkillFile,
      preSkillRaw,
      hadPurposeFile,
      prePurposeRaw,
      snapshotHash: snapshotInfo?.hash || null,
    };
    atomicWrite(
      path.join(paths.appliedDir, `${proposal.id}.json`),
      JSON.stringify(appliedRecord, null, 2) + '\n'
    );

    proposal.status = 'applied';
    proposal.appliedAt = appliedRecord.appliedAt;
    saveProposal(proposal, opts);

    return {
      applied: true,
      rolledBack: false,
      proposalId: proposal.id,
      skillId: proposal.skillId,
      skillPath,
      indexPath,
      snapshotHash: snapshotInfo?.hash || null,
    };
  } catch (err) {
    restoreState();
    return {
      applied: false,
      rolledBack: true,
      reason: 'registration-failed',
      error: err.message,
    };
  }
}

function rejectProposal(proposalId, reason = '', opts = {}) {
  const proposal = loadProposal(proposalId, opts);
  if (!proposal) throw new Error(`Proposal not found: ${proposalId}`);
  proposal.status = 'rejected';
  proposal.rejectedAt = new Date().toISOString();
  proposal.rejectionReason = sanitizeUntrustedText(reason || 'rejected by user', 240);
  saveProposal(proposal, opts);
  return proposal;
}

function rollbackAppliedProposal(proposalId, opts = {}) {
  const { appliedDir } = resolvePaths(opts);
  const recordPath = path.join(appliedDir, `${proposalId}.json`);
  if (!fs.existsSync(recordPath)) {
    throw new Error(`No applied rollback record found for proposal: ${proposalId}`);
  }
  const rec = JSON.parse(fs.readFileSync(recordPath, 'utf-8'));

  if (rec.hadSkillFile) {
    atomicWrite(rec.skillPath, rec.preSkillRaw);
  } else if (fs.existsSync(rec.skillPath)) {
    fs.unlinkSync(rec.skillPath);
  }

  if (rec.hadPurposeFile) {
    atomicWrite(rec.purposePath, rec.prePurposeRaw);
  } else if (fs.existsSync(rec.purposePath)) {
    fs.unlinkSync(rec.purposePath);
  }

  if (!rec.hadSkillDir && fs.existsSync(path.dirname(rec.skillPath))) {
    try {
      fs.rmSync(path.dirname(rec.skillPath), { recursive: true, force: true });
    } catch {
      // best effort
    }
  }

  if (rec.hadIndex && rec.preIndexRaw !== null) {
    atomicWrite(rec.indexPath, rec.preIndexRaw);
  } else if (!rec.hadIndex && fs.existsSync(rec.indexPath)) {
    fs.unlinkSync(rec.indexPath);
  }

  const proposal = loadProposal(proposalId, opts);
  if (proposal) {
    proposal.status = 'rolled_back';
    proposal.rolledBackAt = new Date().toISOString();
    saveProposal(proposal, opts);
  }

  return { rolledBack: true, proposalId, skillId: rec.skillId, indexPath: rec.indexPath };
}

// ── End-to-End Session Processing & Queue Worker ─────────────────────

function processNormalizedSession(normalized, opts = {}) {
  const config = loadConfig(opts);
  const paths = resolvePaths(opts);

  const elig = evaluateSessionEligibility(normalized, config, opts);
  if (!elig.eligible) {
    if (elig.reason === 'duplicate-session') {
      return {
        decision: 'skip',
        reason: 'duplicate-session',
        duplicate: true,
        eventKey: normalized.eventKey,
      };
    }
    const rec = appendDecision({
      eventKey: normalized.eventKey,
      host: normalized.host,
      sessionId: normalized.sessionId,
      decision: 'skip',
      reason: elig.reason,
      activatedSkills: normalized.activatedSkills,
      verificationStatus: normalized.summaryInput?.verification?.status || 'unknown',
    }, opts);
    return { ...rec, proposal: null };
  }

  const evidence = distillSessionEvidence(normalized, config);

  const index = fs.existsSync(paths.globalJsonPath)
    ? JSON.parse(fs.readFileSync(paths.globalJsonPath, 'utf-8'))
    : { version: '1.0', generated: new Date().toISOString(), source: 'global', skills: [], stale: [] };

  const outcome = decideSessionAction(evidence, index, { ...opts, cwd: normalized.cwd || opts.cwd });

  if (outcome.decision === 'skip' || !outcome.proposal) {
    const rec = appendDecision({
      eventKey: normalized.eventKey,
      host: normalized.host,
      sessionId: normalized.sessionId,
      decision: 'skip',
      reason: outcome.reason,
      skillId: outcome.skillId || null,
      activatedSkills: evidence.activatedSkills,
      verificationStatus: evidence.verification.status,
    }, opts);
    return { ...rec, proposal: null };
  }

  const proposal = outcome.proposal;
  saveProposal(proposal, opts);

  let applied = false;
  let applyResult = null;
  const effectiveMode = opts.mode || config.mode || 'review';

  if (effectiveMode === 'auto' && !proposal.requiresApproval && proposal.validation?.valid) {
    applyResult = applyProposal(proposal.id, {
      ...opts,
      autoApply: true,
      cwd: normalized.cwd || opts.cwd,
    });
    applied = Boolean(applyResult.applied);
  }

  const rec = appendDecision({
    eventKey: normalized.eventKey,
    host: normalized.host,
    sessionId: normalized.sessionId,
    decision: outcome.decision,
    reason: outcome.reason,
    skillId: proposal.skillId,
    proposalId: proposal.id,
    applied,
    requiresApproval: proposal.requiresApproval,
    activatedSkills: evidence.activatedSkills,
    verificationStatus: evidence.verification.status,
  }, opts);

  return { ...rec, proposal, applyResult };
}

function processQueue(opts = {}) {
  const { queueDir } = resolvePaths(opts);
  if (!fs.existsSync(queueDir)) return [];
  const files = fs.readdirSync(queueDir).filter(f => f.endsWith('.json')).sort();
  const results = [];
  for (const f of files) {
    const filePath = path.join(queueDir, f);
    try {
      const item = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const res = processNormalizedSession(item.normalized, opts);
      results.push(res);
    } catch (err) {
      results.push({ error: err.message, file: f });
    } finally {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // ignore
      }
    }
  }
  return results;
}

// ── 5. Local Report (Redacted, No Raw Conversations) ─────────────────

function generateReport(opts = {}) {
  const config = loadConfig(opts);
  const decisions = readDecisions(opts);
  const allProposals = listProposals(opts);
  const pendingProposals = allProposals.filter(p => p.status === 'pending');

  const counts = {
    totalDecisions: decisions.length,
    created: decisions.filter(d => d.decision === 'create').length,
    improved: decisions.filter(d => d.decision === 'improve').length,
    skipped: decisions.filter(d => d.decision === 'skip').length,
    applied: decisions.filter(d => d.applied).length,
    pendingProposals: pendingProposals.length,
  };

  const skillTelemetry = {};
  for (const d of decisions) {
    for (const act of (d.activatedSkills || [])) {
      if (!skillTelemetry[act.id]) {
        skillTelemetry[act.id] = { activated: 0, verified_success: 0, failure: 0, unknown: 0 };
      }
      skillTelemetry[act.id].activated += 1;
      const bucket = ['verified_success', 'failure', 'unknown'].includes(act.outcome)
        ? act.outcome
        : 'unknown';
      skillTelemetry[act.id][bucket] += 1;
    }
  }

  return {
    config: {
      enabled: config.enabled,
      mode: config.mode,
      minDurationMinutes: config.minDurationMinutes,
      minToolCalls: config.minToolCalls,
    },
    counts,
    skillTelemetry,
    decisions: decisions.map(d => ({
      ts: d.ts,
      host: d.host,
      eventKey: d.eventKey,
      decision: d.decision,
      reason: redactSecrets(d.reason || ''),
      skillId: d.skillId,
      proposalId: d.proposalId,
      applied: d.applied,
      verificationStatus: d.verificationStatus,
    })),
    pendingProposals: pendingProposals.map(p => ({
      id: p.id,
      action: p.action,
      skillId: p.skillId,
      scope: p.scope,
      ownership: p.ownership,
      requiresApproval: p.requiresApproval,
      approvalReasons: p.approvalReasons || [],
      when: redactSecrets(p.when || ''),
      qualityScore: p.validation?.candidateQuality?.score ?? null,
      generality: p.validation?.generality?.label ?? null,
      valid: Boolean(p.validation?.valid),
    })),
  };
}

function formatReport(report) {
  const lines = [
    '=== Session Learner Report ===',
    `Status: ${report.config.enabled ? 'enabled' : 'disabled (opt-in)'}  |  Mode: ${report.config.mode}`,
    `Thresholds: >= ${report.config.minDurationMinutes} min OR >= ${report.config.minToolCalls} tool calls (+ verified work)`,
    '',
    `Decisions: ${report.counts.totalDecisions} total (create=${report.counts.created}, improve=${report.counts.improved}, skip=${report.counts.skipped}, applied=${report.counts.applied})`,
  ];

  if (report.decisions.length > 0) {
    lines.push('', 'Recent Decisions:');
    for (const d of report.decisions.slice(-10)) {
      const target = d.skillId ? ` [${d.skillId}]` : '';
      const appliedTag = d.applied ? ' (applied)' : '';
      lines.push(`  - ${d.host} ${d.eventKey}: ${d.decision}${target}${appliedTag} — ${d.reason}`);
    }
  }

  lines.push('', `Pending Proposals (${report.pendingProposals.length}):`);
  if (report.pendingProposals.length === 0) {
    lines.push('  (none)');
  } else {
    for (const p of report.pendingProposals) {
      const gate = p.requiresApproval ? `approval required: ${p.approvalReasons.join(', ')}` : 'auto-eligible';
      lines.push(`  - ${p.id} [${p.action} ${p.skillId} (${p.scope})] score=${p.qualityScore ?? 'n/a'} (${gate})`);
      lines.push(`      when: ${p.when}`);
    }
  }

  return lines.join('\n');
}

// ── Host Hook Configuration Snippets ─────────────────────────────────

function generateHookConfig(host) {
  if (host === 'cursor') {
    return {
      file: '.cursor/hooks.json',
      config: {
        version: 1,
        hooks: {
          sessionEnd: [
            {
              command: 'node src/session-learner.mjs hook --host cursor',
            },
          ],
        },
      },
    };
  }
  if (host === 'claude-code' || host === 'claude') {
    return {
      file: '.claude/settings.json',
      config: {
        hooks: {
          SessionEnd: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node src/session-learner.mjs hook --host claude-code',
                },
              ],
            },
          ],
        },
      },
    };
  }
  throw new Error(`Unsupported host "${host}" (expected "cursor" or "claude-code")`);
}

// ── CLI Entry Point ──────────────────────────────────────────────────

const USAGE = `meta-skills session-learn — Opt-in session learning loop (issue #55)

Usage:
  node src/session-learner.mjs config [--enable|--disable] [--mode review|auto] [--min-minutes 15] [--min-tools 30]
  node src/session-learner.mjs hook --host cursor|claude-code [--input <file>] [--force]
  node src/session-learner.mjs process [--mode review|auto] [--global-json <path>] [--project-json <path>] [--skills-dir <dir>]
  node src/session-learner.mjs report [--json]
  node src/session-learner.mjs proposals [--json]
  node src/session-learner.mjs approve <proposal-id> [--global-json <path>]
  node src/session-learner.mjs reject <proposal-id> [--reason "text"]
  node src/session-learner.mjs rollback <proposal-id>
  node src/session-learner.mjs hooks-config --host cursor|claude-code`;

async function cmdSessionLearn(args) {
  const sub = args[0];
  const rest = args.slice(1);

  const getFlag = (name) => {
    const idx = rest.indexOf(name);
    return idx >= 0 && idx + 1 < rest.length ? rest[idx + 1] : null;
  };
  const hasFlag = (name) => rest.includes(name);

  const opts = {};
  if (getFlag('--storage-dir')) opts.storageDir = path.resolve(getFlag('--storage-dir'));
  if (getFlag('--global-json')) opts.globalJsonPath = path.resolve(getFlag('--global-json'));
  if (getFlag('--project-json')) opts.projectJsonPath = path.resolve(getFlag('--project-json'));
  if (getFlag('--skills-dir')) opts.skillsDir = path.resolve(getFlag('--skills-dir'));
  if (getFlag('--history-path')) opts.historyPath = path.resolve(getFlag('--history-path'));
  if (getFlag('--mode')) opts.mode = getFlag('--mode');

  switch (sub) {
    case 'config': {
      const patch = {};
      if (hasFlag('--enable')) patch.enabled = true;
      if (hasFlag('--disable')) patch.enabled = false;
      if (getFlag('--mode')) patch.mode = getFlag('--mode');
      if (getFlag('--min-minutes')) patch.minDurationMinutes = Number(getFlag('--min-minutes'));
      if (getFlag('--min-tools')) patch.minToolCalls = Number(getFlag('--min-tools'));
      const cfg = Object.keys(patch).length > 0 ? saveConfig(patch, opts) : loadConfig(opts);
      console.log(JSON.stringify(cfg, null, 2));
      return;
    }

    case 'hook': {
      const host = getFlag('--host');
      const inputPath = getFlag('--input');
      let rawText = '';
      if (inputPath) {
        rawText = fs.readFileSync(path.resolve(inputPath), 'utf-8');
      } else {
        rawText = fs.readFileSync(0, 'utf-8');
      }
      const payload = JSON.parse(rawText || '{}');
      const res = enqueueSessionEvent(payload, { ...opts, host, force: hasFlag('--force') });
      console.log(JSON.stringify(res));
      return;
    }

    case 'process': {
      const results = processQueue(opts);
      if (hasFlag('--json')) {
        console.log(JSON.stringify({ processed: results.length, results }, null, 2));
      } else {
        console.log(`Processed ${results.length} queued session(s).`);
        for (const r of results) {
          console.log(`  - ${r.host || '?'} ${r.eventKey || ''}: ${r.decision || 'error'} — ${r.reason || r.error}`);
        }
      }
      return;
    }

    case 'report': {
      const report = generateReport(opts);
      if (hasFlag('--json')) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatReport(report));
      }
      return;
    }

    case 'proposals': {
      const list = listProposals({ ...opts, status: hasFlag('--all') ? null : 'pending' });
      if (hasFlag('--json')) {
        console.log(JSON.stringify({ proposals: list }, null, 2));
      } else if (list.length === 0) {
        console.log('No pending proposals.');
      } else {
        for (const p of list) {
          console.log(`${p.id}  [${p.status}]  ${p.action} ${p.skillId} (${p.scope})`);
        }
      }
      return;
    }

    case 'approve': {
      const id = rest[0];
      if (!id) throw new Error('Usage: node src/session-learner.mjs approve <proposal-id>');
      const res = applyProposal(id, opts);
      if (!res.applied) {
        console.error(`✗ Failed to apply ${id}: ${res.reason || res.error}`);
        if (res.errors) for (const e of res.errors) console.error(`  - ${e}`);
        process.exit(1);
      }
      console.log(`✓ Applied ${id} → ${res.skillPath}`);
      console.log(`  Registered in ${res.indexPath}`);
      return;
    }

    case 'reject': {
      const id = rest[0];
      if (!id) throw new Error('Usage: node src/session-learner.mjs reject <proposal-id> [--reason "text"]');
      const res = rejectProposal(id, getFlag('--reason') || '', opts);
      console.log(`✗ Rejected ${res.id}: ${res.rejectionReason}`);
      return;
    }

    case 'rollback': {
      const id = rest[0];
      if (!id) throw new Error('Usage: node src/session-learner.mjs rollback <proposal-id>');
      const res = rollbackAppliedProposal(id, opts);
      console.log(`✓ Rolled back ${res.proposalId} (${res.skillId})`);
      return;
    }

    case 'hooks-config': {
      const host = getFlag('--host') || 'cursor';
      const cfg = generateHookConfig(host);
      console.log(JSON.stringify(cfg, null, 2));
      return;
    }

    default:
      console.log(USAGE);
  }
}

const isMain = process.argv[1] && (
  process.argv[1] === fileURLToPath(import.meta.url) ||
  process.argv[1].endsWith('session-learner.mjs')
);
if (isMain) {
  cmdSessionLearn(process.argv.slice(2)).catch(err => {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  });
}

export {
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
  redactSecrets,
  containsSecrets,
  sanitizeUntrustedText,
  normalizeHostEvent,
  parseCursorSessionEnd,
  parseClaudeCodeSessionEnd,
  evaluateSessionEligibility,
  enqueueSessionEvent,
  distillSessionEvidence,
  collectCandidateSkills,
  findMatchingSkill,
  decideSessionAction,
  validateProposal,
  saveProposal,
  loadProposal,
  listProposals,
  applyProposal,
  rejectProposal,
  rollbackAppliedProposal,
  processNormalizedSession,
  processQueue,
  readDecisions,
  generateReport,
  formatReport,
  generateHookConfig,
  cmdSessionLearn,
};
