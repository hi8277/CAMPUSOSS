import fs from "node:fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRole } from "@/modules/auth/rbac";
import {
  loadDemoDataset,
  resolveSafeDemoAssetPath,
  type DemoDatasetKey,
} from "@/modules/photo-attendance/demo-dataset";
import {
  FaceServiceError,
  getFaceServiceClient,
  type GalleryItem,
} from "@/modules/photo-attendance/service-client";
import { validatePhotoBuffer } from "@/modules/photo-attendance/uploads";

const DemoScanRequestSchema = z.object({
  dataset: z.enum(["synthetic", "volunteers"]).default("volunteers"),
  scenePath: z.string().min(1),
});
const MAX_DEMO_REFERENCE_PHOTOS = 8;

const globalForDemoGallery = globalThis as unknown as {
  demoGalleriesByKey?: Partial<Record<DemoDatasetKey, GalleryItem[]>>;
};

export async function POST(req: NextRequest) {
  const guard = await requireRole(["FACULTY", "ADMIN"]);
  if (!guard.ok) return guard.response;

  const contentType = req.headers.get("content-type") ?? "";
  let datasetKey: DemoDatasetKey = "volunteers";
  let sceneBytes: Buffer;
  let sceneFilename = "scene.jpg";
  let sceneMime = "image/jpeg";
  let customRefFiles: File[] = [];
  let customRefNames: string[] = [];

  if (contentType.includes("multipart/form-data")) {
    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return NextResponse.json(
        { error: "Expected valid multipart/form-data payload." },
        { status: 400 }
      );
    }

    const rawDataset = String(formData.get("dataset") ?? "volunteers");
    datasetKey = rawDataset === "synthetic" ? "synthetic" : "volunteers";

    const uploadedScene = formData.get("file");
    const presetScenePath = String(formData.get("scenePath") ?? "").trim();

    if (uploadedScene instanceof File && uploadedScene.size > 0) {
      const buf = Buffer.from(await uploadedScene.arrayBuffer());
      const check = validatePhotoBuffer(buf, uploadedScene.name || "uploaded-photo");
      if (!check.valid) {
        return NextResponse.json({ error: check.error }, { status: check.status });
      }
      sceneBytes = buf;
      sceneFilename = uploadedScene.name || "uploaded-photo.jpg";
      sceneMime = check.mime;
    } else if (presetScenePath) {
      const resolvedScene = await resolveSafeDemoAssetPath(presetScenePath);
      const expectedPrefix =
        datasetKey === "volunteers"
          ? "volunteers/classroom_captures/"
          : "classroom_captures/";
      if (!resolvedScene || !presetScenePath.startsWith(expectedPrefix)) {
        return NextResponse.json(
          { error: "Selected demo classroom scene was not found." },
          { status: 404 }
        );
      }
      sceneBytes = await fs.readFile(resolvedScene);
      sceneFilename = presetScenePath.split("/").pop() || "scene.jpg";
    } else {
      return NextResponse.json(
        { error: "Choose a preset scene or upload a photo to scan." },
        { status: 400 }
      );
    }

    customRefFiles = formData
      .getAll("referenceFiles")
      .filter((entry): entry is File => entry instanceof File && entry.size > 0);
    if (customRefFiles.length > MAX_DEMO_REFERENCE_PHOTOS) {
      return NextResponse.json(
        { error: `At most ${MAX_DEMO_REFERENCE_PHOTOS} reference portraits may be uploaded.` },
        { status: 400 }
      );
    }
    customRefNames = formData.getAll("referenceNames").map((entry) => String(entry));
  } else {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }

    const parsed = DemoScanRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid demo scan payload." }, { status: 400 });
    }

    datasetKey = parsed.data.dataset;
    const resolvedScene = await resolveSafeDemoAssetPath(parsed.data.scenePath);
    const expectedPrefix =
      datasetKey === "volunteers"
        ? "volunteers/classroom_captures/"
        : "classroom_captures/";

    if (!resolvedScene || !parsed.data.scenePath.startsWith(expectedPrefix)) {
      return NextResponse.json(
        { error: "Selected demo classroom scene was not found." },
        { status: 404 }
      );
    }
    sceneBytes = await fs.readFile(resolvedScene);
    sceneFilename = parsed.data.scenePath.split("/").pop() || "scene.jpg";
  }

  const dataset = await loadDemoDataset(datasetKey);
  const client = getFaceServiceClient();

  try {
    const cache =
      globalForDemoGallery.demoGalleriesByKey ??
      (globalForDemoGallery.demoGalleriesByKey = {});

    let baseGallery = cache[datasetKey];
    if (!baseGallery || baseGallery.length === 0) {
      const builtGallery: GalleryItem[] = [];
      for (const profile of dataset.profiles) {
        const refPath = await resolveSafeDemoAssetPath(profile.referenceImage);
        if (!refPath) continue;
        const refBytes = await fs.readFile(refPath);
        try {
          const embedded = await client.embedFace(
            refBytes,
            `${profile.studentId}.jpg`,
            "image/jpeg"
          );
          builtGallery.push({
            studentId: profile.studentId,
            embedding: embedded.embedding,
          });
        } catch (err) {
          if (err instanceof FaceServiceError && err.statusCode === 503) {
            throw err;
          }
        }
      }
      cache[datasetKey] = builtGallery;
      baseGallery = builtGallery;
    }

    const activeGallery: GalleryItem[] = [...baseGallery];
    const customReferences = new Map<
      string,
      { studentId: string; displayName: string; referenceUrl: string }
    >();

    for (const [index, customRefFile] of customRefFiles.entries()) {
      const refBuf = Buffer.from(await customRefFile.arrayBuffer());
      const refCheck = validatePhotoBuffer(refBuf, customRefFile.name || "reference-photo");
      if (!refCheck.valid) {
        return NextResponse.json({ error: refCheck.error }, { status: refCheck.status });
      }
      const studentId = `CUSTOM_REF_${index + 1}`;
      const displayName =
        customRefNames[index]?.trim().slice(0, 60) ||
        customRefFile.name.replace(/\.[^.]+$/, "").slice(0, 60) ||
        `Uploaded Portrait ${index + 1}`;
      const embeddedCustom = await client.embedFace(
        refBuf,
        customRefFile.name || "custom-ref.jpg",
        refCheck.mime
      );
      activeGallery.push({
        studentId,
        embedding: embeddedCustom.embedding,
      });
      customReferences.set(studentId, {
        studentId,
        displayName,
        referenceUrl: `data:${refCheck.mime};base64,${refBuf.toString("base64")}`,
      });
    }

    const analysis = await client.analyzePhoto(
      sceneBytes,
      sceneFilename,
      sceneMime,
      activeGallery,
      0
    );

    const profileById = new Map(dataset.profiles.map((p) => [p.studentId, p]));

    return NextResponse.json({
      demoLabel: "UNCALIBRATED DEMO",
      dataset: datasetKey,
      thresholdStatus: analysis.thresholdStatus,
      registeredProfiles: activeGallery.length,
      totalRosterCount: dataset.profiles.length + customRefFiles.length,
      facesDetected: analysis.faces.length,
      sceneWidth: analysis.width,
      sceneHeight: analysis.height,
      detections: analysis.faces.map((face, idx) => {
        const studentId = face.studentId;
        const customReference = studentId ? customReferences.get(studentId) : undefined;
        const matched = studentId ? profileById.get(studentId) ?? null : null;
        return {
          id: `demo-face-${idx + 1}`,
          bbox: face.bbox,
          similarity: face.similarity,
          detectionConfidence: face.detectionConfidence,
          status: face.status,
          flaggedForReview: face.flaggedForReview,
          reviewReason: face.reviewReason,
          cropDataUrl: `data:${face.cropMime};base64,${face.cropBase64}`,
          candidate: customReference
            ? {
                studentId: customReference.studentId,
                displayName: customReference.displayName,
                referenceUrl: customReference.referenceUrl,
              }
            : matched
            ? {
                studentId: matched.studentId,
                displayName: matched.displayName,
                referenceUrl: `/api/photo-attendance/demo/asset?path=${encodeURIComponent(matched.referenceImage)}`,
              }
            : null,
        };
      }),
    });
  } catch (error) {
    if (error instanceof FaceServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Demo face scan failed." },
      { status: 500 }
    );
  }
}
