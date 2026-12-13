import type { VerifierDetectionInfo } from "@pi-workbench/shared";
import type { VerifierPlugin } from "@pi-workbench/verification-engine";
import { BlenderVerifierPlugin } from "./blender.js";
import { CustomVerifierPlugin } from "./custom.js";
import { SweVerifierPlugin } from "./swe.js";

export * from "./swe.js";
export * from "./blender.js";
export * from "./custom.js";

export class VerifierRegistry {
  private readonly plugins = new Map<string, VerifierPlugin>();

  register(plugin: VerifierPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  get(id: string): VerifierPlugin | undefined {
    return this.plugins.get(id);
  }

  list(): VerifierPlugin[] {
    return Array.from(this.plugins.values());
  }

  async detectAll(workspaceDir: string): Promise<VerifierDetectionInfo[]> {
    const results: VerifierDetectionInfo[] = [];
    for (const plugin of this.plugins.values()) {
      const det = await plugin.detect(workspaceDir);
      results.push({
        pluginId: plugin.id,
        label: plugin.label,
        description: plugin.description,
        detected: det.detected,
        confidence: det.confidence,
        summary: det.summary,
        suggestedConfig: det.suggestedConfig,
      });
    }
    return results.sort((a, b) => b.confidence - a.confidence);
  }

  async resolvePlugin(
    workspaceDir: string,
    requestedId: "auto" | string,
  ): Promise<{ plugin: VerifierPlugin; detections: VerifierDetectionInfo[] }> {
    const detections = await this.detectAll(workspaceDir);
    if (requestedId !== "auto") {
      const exact = this.plugins.get(requestedId);
      if (exact) return { plugin: exact, detections };
    }
    const top = detections.find((d) => d.detected);
    const chosen = (top && this.plugins.get(top.pluginId)) ?? this.plugins.get("swe")!;
    return { plugin: chosen, detections };
  }
}

export function createDefaultVerifierRegistry(): VerifierRegistry {
  const reg = new VerifierRegistry();
  reg.register(new SweVerifierPlugin());
  reg.register(new BlenderVerifierPlugin());
  reg.register(new CustomVerifierPlugin());
  return reg;
}
