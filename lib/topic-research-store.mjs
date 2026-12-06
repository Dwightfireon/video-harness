/* Revalidate persisted tool material before enabling a new question's enqueue.
 * A model-written status/recordPath alone is never an admission receipt. */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeTopicResearch } from './topic-contract.mjs';
import { assessDiscoveryCandidate } from './discovery-evidence.mjs';

const VALIDATION_CACHE = new Map();
const MAX_CACHE_ENTRIES = 512;

export function validatedTopicResearch(root, record, { baseReal } = {}) {
  const sources = Array.isArray(record.sources) ? record.sources : [];
  if (!root || !record?.research?.recordPath) return false;
  try {
    const base = baseReal || fs.realpathSync(root);
    const file = fs.realpathSync(path.join(base, record.research.recordPath));
    if (!file.startsWith(base + path.sep)) return false;
    const stat = fs.statSync(file, { bigint: true });
    if (stat.size > 16n * 1024n * 1024n) return false;
    const fileStamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const cached = VALIDATION_CACHE.get(file);
    if (cached && cached.fileStamp === fileStamp && cached.recordRef === record) return cached.ok;
    const research = normalizeTopicResearch(record.research, sources);
    if (!research?.recordPath) return false;
    const recordKey = JSON.stringify([record.id, record.topic, record.coreQuestion, record.question, record.why, record.outline, sources, research]);
    if (cached && cached.fileStamp === fileStamp && cached.recordKey === recordKey) return cached.ok;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    let ok = false;
    if (saved.version === 1 && saved.topicId === record.id && Array.isArray(saved.searches) && Array.isArray(saved.pages) &&
      new Set(saved.searches.map(item => item?.query?.trim()).filter(Boolean)).size >= 2 &&
      saved.questionSnapshot?.topic === record.topic && saved.questionSnapshot?.coreQuestion === record.coreQuestion &&
      JSON.stringify(saved.questionSnapshot?.question) === JSON.stringify(record.question)) {
      ok = assessDiscoveryCandidate({ kind: research.kind, selectionReason: research.selectionReason,
        why: saved.validationContext?.why || record.why, outline: saved.validationContext?.outline || record.outline, evidence: research.sources }, {
        sources, research: saved, now: saved.at, window: saved.window || null,
      }).ok;
    }
    if (VALIDATION_CACHE.size >= MAX_CACHE_ENTRIES) VALIDATION_CACHE.delete(VALIDATION_CACHE.keys().next().value);
    VALIDATION_CACHE.set(file, { fileStamp, recordKey, recordRef: record, ok });
    return ok;
  } catch { return false; }
}

export function canEnqueueTopic(root, record, opts) {
  if (record.status === 'suggestion' || record.status === 'duplicate') return false;
  if (!record.question?.version) return true; // historical/manual topics keep their original behavior
  return record.question.version === 1 && record.researchAssessment?.status === 'leads' && validatedTopicResearch(root, record, opts);
}
