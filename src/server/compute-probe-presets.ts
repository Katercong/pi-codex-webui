import type { ComputeProbePresetId } from "../shared/jobs.js";

export const COMPUTE_PROBE_PRESETS = {
  "local-gpu": {
    label: "本机 GPU",
    statusCommand: "nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader",
    stopCommand: "", timeoutSec: 15,
  },
  colabctl: {
    label: "Colab 算力", statusCommand: "colabctl sessions", stopCommand: "", timeoutSec: 25,
  },
  "local-comfyui": {
    label: "本地 ComfyUI",
    statusCommand: "curl -fsS --max-time 3 http://127.0.0.1:8188/system_stats",
    stopCommand: "", timeoutSec: 10,
  },
} as const;

export function isComputeProbePresetId(id: unknown): id is ComputeProbePresetId {
  return typeof id === "string" && Object.hasOwn(COMPUTE_PROBE_PRESETS, id);
}

export function resolveComputeProbePreset(id: unknown) {
  return isComputeProbePresetId(id) ? COMPUTE_PROBE_PRESETS[id] : null;
}

export function isPureComputeProbePreset(input: Record<string, unknown>) {
  return isComputeProbePresetId(input.presetId) &&
    [input.statusCommand, input.stopCommand].every(v => v == null || (typeof v === "string" && !v.trim()));
}
