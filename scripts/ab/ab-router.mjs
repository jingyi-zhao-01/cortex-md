#!/usr/bin/env node

/**
 * Deterministic A/B router and unified JSONL telemetry writer for
 * OpenViking (Group A) vs cortex-md (Group B).
 */

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function getCortexHome() {
  return process.env.CORTEX_MD_HOME || join(homedir(), ".cortex-md");
}

export function getAbConfigPath() {
  return process.env.CORTEX_AB_CONFIG || join(getCortexHome(), "ab-test.json");
}

export function getAbLogPath() {
  return process.env.CORTEX_AB_LOG || join(getCortexHome(), ".index", "ab-log.jsonl");
}

export const DEFAULT_AB_CONFIG = Object.freeze({
  enabled: false,
  mode: "openviking",
  cortexPercent: 50,
  salt: "cortex-vs-ov-2026-12",
  shadowOnControl: false,
  maxTokens: 600,
  limit: 4,
  maxTier: "l1",
  minScore: 0.35,
  overrides: {},
});

/**
 * Safely load ~/.cortex-md/ab-test.json.
 * Missing or invalid config fails closed to enabled=false (100% OpenViking).
 */
export function loadAbConfig(configPath = getAbConfigPath()) {
  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_AB_CONFIG };
    }
    return {
      ...DEFAULT_AB_CONFIG,
      ...parsed,
      overrides:
        parsed.overrides && typeof parsed.overrides === "object" && !Array.isArray(parsed.overrides)
          ? parsed.overrides
          : {},
    };
  } catch {
    return { ...DEFAULT_AB_CONFIG };
  }
}

/**
 * Compute deterministic hash bucket in [0, 99] from SHA-256(salt + ":" + conversationId).
 */
export function computeHashMod(conversationId, salt = "cortex-vs-ov-2026-12") {
  const digest = createHash("sha256")
    .update(`${String(salt || "")}:${String(conversationId || "")}`)
    .digest();
  return digest.readUInt32BE(0) % 100;
}

/**
 * Deterministic per-session bucket assignment.
 *
 * Returns:
 *   {
 *     bucket: "cortex-md" | "openviking",
 *     hashMod: number | null,
 *     mode: string,
 *     shadow: boolean,
 *     reason: string
 *   }
 */
export function decideBucket({ conversationId, config }) {
  const cfg = config && typeof config === "object" ? config : DEFAULT_AB_CONFIG;
  const mode = String(cfg.mode || "split").trim().toLowerCase();

  if (cfg.enabled !== true) {
    return {
      bucket: "openviking",
      hashMod: null,
      mode: "disabled",
      shadow: false,
      reason: "disabled",
    };
  }

  const convId = typeof conversationId === "string" ? conversationId.trim() : "";

  if (convId && cfg.overrides && typeof cfg.overrides === "object") {
    const ov = cfg.overrides[convId];
    if (ov === "cortex-md" || ov === "openviking") {
      return {
        bucket: ov,
        hashMod: null,
        mode,
        shadow: false,
        reason: "override",
      };
    }
  }

  if (mode === "openviking") {
    return {
      bucket: "openviking",
      hashMod: null,
      mode: "openviking",
      shadow: false,
      reason: "mode_openviking",
    };
  }

  if (mode === "cortex") {
    return {
      bucket: "cortex-md",
      hashMod: null,
      mode: "cortex",
      shadow: false,
      reason: "mode_cortex",
    };
  }

  if (mode === "shadow") {
    return {
      bucket: "openviking",
      hashMod: null,
      mode: "shadow",
      shadow: true,
      reason: "mode_shadow",
    };
  }

  // Default: "split"
  if (!convId) {
    return {
      bucket: "openviking",
      hashMod: null,
      mode: "split",
      shadow: Boolean(cfg.shadowOnControl),
      reason: "missing_conversation_id",
    };
  }

  const pctRaw = Number(cfg.cortexPercent);
  const pct = Number.isFinite(pctRaw) ? Math.max(0, Math.min(100, pctRaw)) : 50;
  const hashMod = computeHashMod(convId, cfg.salt ?? DEFAULT_AB_CONFIG.salt);

  if (hashMod < pct) {
    return {
      bucket: "cortex-md",
      hashMod,
      mode: "split",
      shadow: false,
      reason: "split_bucket_b",
    };
  }

  return {
    bucket: "openviking",
    hashMod,
    mode: "split",
    shadow: Boolean(cfg.shadowOnControl),
    reason: "split_bucket_a",
  };
}

/**
 * Conservative CJK-aware token estimator calibrated against BPE tokenizers
 * (tiktoken o200k_base & cl100k_base).
 *
 * - Non-ASCII (CJK, fullwidth punctuation, symbols): 1.25 tok/code-unit
 * - ASCII digits / punctuation / symbols / newlines: 0.55 tok/char
 * - ASCII letters & spaces:                          0.25 tok/char
 */
export function estimateTokens(text) {
  if (typeof text !== "string" || !text) return 0;
  let nonAscii = 0;
  let asciiSym = 0;
  let asciiWord = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) {
      nonAscii += 1;
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x20) {
      asciiWord += 1;
    } else {
      asciiSym += 1;
    }
  }
  return Math.ceil(nonAscii * 1.25 + asciiSym * 0.55 + asciiWord * 0.25);
}

/**
 * Append a single JSONL telemetry event to ~/.cortex-md/.index/ab-log.jsonl.
 * Never throws so telemetry issues cannot break a user turn.
 */
export function appendAbEvent(event, logPath = getAbLogPath()) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const record = {
      ts: new Date().toISOString(),
      ...event,
    };
    appendFileSync(logPath, JSON.stringify(record) + "\n", "utf-8");
    return true;
  } catch {
    return false;
  }
}
