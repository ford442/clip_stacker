import { describe, it, expect } from "vitest";
import type { ClipGroup, ClipTransition } from "../types";
import { createProjectSnapshot, serializeProject, applyProjectData } from "./index";
import { createTestClip } from "./project.test.helpers";

describe("project - Serialize/Apply Roundtrip", () => {
  it("should roundtrip simple project: serialize then apply", async () => {
    // Create original project
    const originalClips = [
      createTestClip("a", 5, "Clip A"),
      createTestClip("b", 3, "Clip B"),
    ];
    const originalTransitions: ClipTransition[] = [
      { afterClipIndex: 1, type: "dissolve", duration: 0.5 },
    ];

    // Serialize
    const serialized = serializeProject(createProjectSnapshot({ clips: originalClips, transitions: originalTransitions }));

    // Apply (simulate loading)
    const result = await applyProjectData(serialized, originalClips);

    // Verify roundtrip
    expect(result.clips).toHaveLength(2);
    expect(result.clips[0]!.title).toBe("Clip A");
    expect(result.clips[1]!.title).toBe("Clip B");
    expect(result.transitions).toHaveLength(1);
    expect(result.transitions[0]!.type).toBe("dissolve");
  });

  it("should roundtrip clip audio effects and drop malformed bands", async () => {
    const audioEffects = {
      eq: [
        { type: "lowShelf" as const, frequency: 120, gainDb: 3, q: 0.7, enabled: true },
        { type: "peaking" as const, frequency: 2500, gainDb: -4, q: 2, enabled: false },
      ],
      compressor: {
        enabled: true,
        thresholdDb: -18,
        ratio: 3,
        attack: 0.005,
        release: 0.12,
        kneeDb: 4,
        makeupDb: 2,
      },
    };
    const clips = [{ ...createTestClip("a", 5, "Clip A"), audioEffects }, createTestClip("b", 3, "Clip B")];
    const serialized = serializeProject(createProjectSnapshot({ clips }));
    expect(serialized.clips[0]!.audioEffects).toEqual(audioEffects);
    expect(serialized.clips[1]!.audioEffects).toBeUndefined();

    const result = await applyProjectData(serialized, clips);
    expect(result.clips[0]!.audioEffects).toEqual(audioEffects);
    expect(result.clips[1]!.audioEffects).toBeUndefined();

    const tampered = structuredClone(serialized);
    (tampered.clips[0] as { audioEffects: unknown }).audioEffects = {
      eq: [{ type: "notch", frequency: 1 }, "junk"],
    };
    const loaded = await applyProjectData(tampered, clips);
    expect(loaded.clips[0]!.audioEffects).toBeUndefined();
  });

  it("should roundtrip clip audio restoration and coerce a tampered chain", async () => {
    const audioRestoration = {
      declick: { enabled: true, thresholdDb: 20, longestMs: 1.5 },
      dehum: { enabled: false, frequency: 59.97, q: 40, harmonics: 6 },
      denoise: { enabled: true, amount: 0.8, reductionDb: 24 },
    };
    const clips = [{ ...createTestClip("a", 5, "Clip A"), audioRestoration }, createTestClip("b", 3, "Clip B")];
    const serialized = serializeProject(createProjectSnapshot({ clips }));
    expect(serialized.clips[0]!.audioRestoration).toEqual(audioRestoration);
    expect(serialized.clips[1]!.audioRestoration).toBeUndefined();
    const result = await applyProjectData(serialized, clips);
    expect(result.clips[0]!.audioRestoration).toEqual(audioRestoration);

    const tampered = structuredClone(serialized);
    (tampered.clips[0] as { audioRestoration: unknown }).audioRestoration = { denoise: { amount: 9 }, dehum: "junk" };
    const loaded = await applyProjectData(tampered, clips);
    expect(loaded.clips[0]!.audioRestoration).toEqual({ denoise: { enabled: true, amount: 1, reductionDb: 30 } });
  });

  it("should roundtrip a custom WGSL transition and its params", async () => {
    const clips = [createTestClip("a", 5, "Clip A"), createTestClip("b", 3, "Clip B")];
    const expression = "mix(sampleTo(uv), sampleFrom(uv), u.progress * u.custom0)";
    const transitions: ClipTransition[] = [
      {
        afterClipIndex: 1,
        type: "custom",
        duration: 0.4,
        params: { amount: 0.5 },
        customShader: expression,
      },
    ];

    const serialized = serializeProject(createProjectSnapshot({ clips, transitions }));
    expect(serialized.transitions?.[0]!.customShader).toBe(expression);

    const result = await applyProjectData(serialized, clips);
    expect(result.transitions[0]!.type).toBe("custom");
    expect(result.transitions[0]!.customShader).toBe(expression);
    expect(result.transitions[0]!.params).toEqual({ amount: 0.5 });
  });

  it("should roundtrip picture-transform keyframes and add none when absent", async () => {
    const keyframes = {
      rotation: [
        { t: 0, value: 0 },
        { t: 2, value: 90 },
      ],
      scaleX: [{ t: 0, value: 1.5 }],
      scaleY: [{ t: 0, value: 0.75 }],
      anchorX: [{ t: 0, value: 0 }],
      anchorY: [{ t: 0, value: 1 }],
    };
    const clips = [
      { ...createTestClip("a", 5, "Clip A"), keyframes },
      createTestClip("b", 3, "Clip B"),
    ];

    const serialized = serializeProject(createProjectSnapshot({ clips }));
    expect(serialized.clips[0]!.keyframes).toEqual(keyframes);
    // An untransformed clip stays exactly as it was: no keyframes key at all.
    expect(serialized.clips[1]).not.toHaveProperty("keyframes");

    const result = await applyProjectData(serialized, clips);
    expect(result.clips[0]!.keyframes).toEqual(keyframes);
    expect(result.clips[1]!.keyframes).toBeUndefined();
  });

  it("should roundtrip the stabilize toggle without its matrices", async () => {
    const clips = [
      { ...createTestClip("a", 5, "Clip A"), stabilize: true },
      createTestClip("b", 3, "Clip B"),
    ];
    const serialized = serializeProject(createProjectSnapshot({ clips }));
    expect(serialized.clips[0]!.stabilize).toBe(true);
    expect(serialized.clips[1]).not.toHaveProperty("stabilize");
    // Matrices are derived data — keeping them out is what stops a project
    // file growing tens of KB per stabilized clip.
    expect(JSON.stringify(serialized)).not.toContain("matrices");

    const result = await applyProjectData(serialized, clips);
    expect(result.clips[0]!.stabilize).toBe(true);
    expect(result.clips[0]!.stabilization).toBeUndefined();
    expect(result.clips[1]!.stabilize).toBeUndefined();
  });

  it("should roundtrip a source colour space override and drop unknown ones", async () => {
    const clips = [
      { ...createTestClip("a", 5, "Clip A"), colorSpaceOverride: "rec2020-hlg" as const },
      createTestClip("b", 3, "Clip B"),
    ];
    const serialized = serializeProject(createProjectSnapshot({ clips }));
    expect(serialized.clips[0]!.colorSpaceOverride).toBe("rec2020-hlg");
    expect(serialized.clips[1]).not.toHaveProperty("colorSpaceOverride");

    const result = await applyProjectData(serialized, clips);
    expect(result.clips[0]!.colorSpaceOverride).toBe("rec2020-hlg");
    expect(result.clips[1]!.colorSpaceOverride).toBeUndefined();

    (serialized.clips[0] as { colorSpaceOverride?: string }).colorSpaceOverride = "aces-cct";
    const unknown = await applyProjectData(serialized, clips);
    expect(unknown.clips[0]!.colorSpaceOverride).toBeUndefined();
  });

  it("should roundtrip the proxy record but never proxy bytes", async () => {
    const proxy = { profile: "h264-960-v1", hash: "ab".repeat(32), width: 1706, height: 960 };
    const clips = [
      { ...createTestClip("a", 5, "Clip A"), proxy },
      createTestClip("b", 3, "Clip B"),
    ];
    const serialized = serializeProject(createProjectSnapshot({ clips }));
    expect(serialized.clips[0]!.proxy).toEqual(proxy);
    expect(serialized.clips[1]).not.toHaveProperty("proxy");
    expect(JSON.stringify(serialized)).not.toContain("data:");

    const result = await applyProjectData(serialized, clips);
    expect(result.clips[0]!.proxy).toEqual(proxy);
    expect(result.clips[1]!.proxy).toBeUndefined();
  });

  it("should drop a malformed proxy record on load", async () => {
    const clips = [createTestClip("a", 5, "Clip A")];
    const serialized = serializeProject(createProjectSnapshot({ clips }));
    serialized.clips[0]!.proxy = { profile: "h264-960-v1", hash: "not hex!", width: 0, height: 960 };
    const result = await applyProjectData(serialized, clips);
    expect(result.clips[0]!.proxy).toBeUndefined();
  });

  it("should load pre-custom-shader projects without a shader field", async () => {
    const clips = [createTestClip("a", 5, "Clip A"), createTestClip("b", 3, "Clip B")];
    const serialized = serializeProject(createProjectSnapshot({ clips, transitions: [{ afterClipIndex: 1, type: "filmBurn", duration: 0.5 }] }));
    expect(serialized.transitions?.[0]).not.toHaveProperty("customShader");

    const result = await applyProjectData(serialized, clips);
    expect(result.transitions[0]!.type).toBe("filmBurn");
    expect(result.transitions[0]!.customShader).toBeUndefined();
  });

  it("should roundtrip complex project with A/B groups", async () => {
    // Create original project with A/B groups
    const clipA = createTestClip("a", 5, "Version A", "group1", "A");
    const clipB = createTestClip("b", 5, "Version B", "group1", "B");
    const clipGroups: ClipGroup[] = [
      {
        id: "group1",
        variants: { A: clipA, B: clipB },
        activeVariant: "B",
      },
    ];

    // Serialize
    const serialized = serializeProject(createProjectSnapshot({ clips: [clipA, clipB], clipGroups }));

    // Apply
    const result = await applyProjectData(serialized, [clipA, clipB]);

    // Verify roundtrip
    expect(result.clipGroups).toHaveLength(1);
    expect(result.clipGroups[0]!.activeVariant).toBe("B");
  });

  it("should roundtrip overlay keying settings", async () => {
    const logo = createTestClip("logo", 5, "Channel bug");
    logo.layerIndex = 1;
    logo.overlayBlend = "chroma";
    logo.chromaKey = { color: "#00FF00", similarity: 0.25, blend: 0.05 };

    const serialized = serializeProject(createProjectSnapshot({ clips: [logo] }));
    expect(serialized.clips[0]!.overlayBlend).toBe("chroma");
    expect(serialized.clips[0]!.chromaKey).toEqual({
      color: "#00FF00",
      similarity: 0.25,
      blend: 0.05,
    });

    const result = await applyProjectData(serialized, [logo]);
    expect(result.clips[0]!.overlayBlend).toBe("chroma");
    expect(result.clips[0]!.chromaKey).toEqual({
      color: "#00FF00",
      similarity: 0.25,
      blend: 0.05,
    });
  });

  it("should omit overlay keying for clips that do not use it", () => {
    const serialized = serializeProject(createProjectSnapshot({ clips: [createTestClip("a", 5)] }));
    expect(serialized.clips[0]!.overlayBlend).toBeUndefined();
    expect(serialized.clips[0]!.chromaKey).toBeUndefined();
  });
});
