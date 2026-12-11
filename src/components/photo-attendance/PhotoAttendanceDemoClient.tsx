"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  Check,
  RefreshCw,
  Save,
  ShieldAlert,
  Upload,
  UserCheck,
  Users,
  X,
} from "lucide-react";
import { z } from "zod";
import { BracketLabel } from "@/components/brand/BracketLabel";
import { CornerFrame } from "@/components/brand/CornerFrame";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import type {
  DemoDatasetKey,
  LoadedDemoDataset,
} from "@/modules/photo-attendance/demo-dataset";

interface DemoDetection {
  id: string;
  bbox: { x: number; y: number; width: number; height: number };
  similarity: number;
  detectionConfidence: number;
  status: "LIKELY" | "NEEDS_REVIEW" | "UNKNOWN";
  flaggedForReview: boolean;
  reviewReason: string | null;
  cropDataUrl: string;
  candidate: {
    studentId: string;
    displayName: string;
    referenceUrl: string;
  } | null;
}

interface DemoScanPayload {
  demoLabel: string;
  dataset: DemoDatasetKey;
  thresholdStatus: string;
  registeredProfiles: number;
  totalRosterCount: number;
  facesDetected: number;
  sceneWidth: number;
  sceneHeight: number;
  detections: DemoDetection[];
}

interface InitialServiceStatus {
  online: boolean;
  error?: string;
}

const MAX_DEMO_REFERENCE_PHOTOS = 8;
const TEMPORARY_SAVES_STORAGE_KEY = "campusos-photo-attendance-demo-saves";
const TemporaryDemoSaveSchema = z.object({
  id: z.string(),
  savedAt: z.string(),
  datasetLabel: z.string(),
  matches: z.array(
    z.object({
      detectionId: z.string(),
      studentId: z.string(),
      displayName: z.string(),
      similarity: z.number(),
      cropDataUrl: z.string(),
    })
  ),
});
type TemporaryDemoSave = z.infer<typeof TemporaryDemoSaveSchema>;

const UPLOAD_ONLY_DEMO_DATASET: LoadedDemoDataset = {
  key: "synthetic",
  label: "Upload-only demo",
  warning:
    "Bundled demo assets are not installed. Upload a scene and optional single-face reference portraits to test matching. Results are uncalibrated and never write to real tables.",
  profiles: [],
  scenes: [],
};

export function PhotoAttendanceDemoClient({
  actor,
  datasets,
  initialServiceStatus,
}: {
  actor: { role: "FACULTY" | "ADMIN"; name: string; identifier: string };
  datasets: LoadedDemoDataset[];
  initialServiceStatus: InitialServiceStatus;
}) {
  const [serviceStatus, setServiceStatus] = useState<InitialServiceStatus>(initialServiceStatus);
  const datasetOptions =
    datasets.length > 0 ? datasets : [UPLOAD_ONLY_DEMO_DATASET];
  const [activeDatasetKey, setActiveDatasetKey] = useState<DemoDatasetKey>(
    datasetOptions[0]?.key ?? "synthetic"
  );

  const activeDataset =
    datasetOptions.find((d) => d.key === activeDatasetKey) ??
    datasetOptions[0] ??
    UPLOAD_ONLY_DEMO_DATASET;

  const [selectedScenePath, setSelectedScenePath] = useState(
    activeDataset?.scenes[0]?.relativePath ?? ""
  );
  const [customPhotoFile, setCustomPhotoFile] = useState<File | null>(null);
  const [customPhotoPreviewUrl, setCustomPhotoPreviewUrl] = useState<string | null>(null);
  const [customRefFiles, setCustomRefFiles] = useState<Array<{ file: File; name: string }>>([]);

  // Streamlined mode: auto-mark unflagged LIKELY candidates Present so reviewer only checks non-LIKELY
  const [reviewNonLikelyOnly, setReviewNonLikelyOnly] = useState(true);

  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<DemoScanPayload | null>(null);
  const [temporarySaves, setTemporarySaves] = useState<TemporaryDemoSave[]>([]);
  const [temporarySaveMessage, setTemporarySaveMessage] = useState<string | null>(null);
  const [temporarySaveError, setTemporarySaveError] = useState<string | null>(null);

  const [decisions, setDecisions] = useState<Record<string, "CONFIRMED" | "REJECTED">>({});
  const [manualVerifiedIds, setManualVerifiedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!customPhotoFile) {
      setCustomPhotoPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(customPhotoFile);
    setCustomPhotoPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [customPhotoFile]);

  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(TEMPORARY_SAVES_STORAGE_KEY);
      if (!stored) return;
      const parsed: unknown = JSON.parse(stored);
      if (!Array.isArray(parsed)) {
        throw new Error("Stored temporary matches have an invalid format.");
      }
      const validated = parsed.map((item) => TemporaryDemoSaveSchema.parse(item));
      setTemporarySaves(validated);
    } catch (error) {
      setTemporarySaveError(
        error instanceof Error ? error.message : "Could not load temporary demo matches."
      );
    }
  }, []);

  const backHref = actor.role === "ADMIN" ? "/dashboard/admin" : "/dashboard/faculty";
  const profiles = activeDataset.profiles;
  const scenes = activeDataset.scenes;

  const handleSelectDataset = (key: DemoDatasetKey) => {
    const target = datasetOptions.find((d) => d.key === key);
    if (!target) return;
    setActiveDatasetKey(key);
    setSelectedScenePath(target.scenes[0]?.relativePath ?? "");
    setCustomPhotoFile(null);
    setCustomRefFiles([]);
    setScanResult(null);
    setScanError(null);
    setDecisions({});
    setManualVerifiedIds({});
  };

  const handleCheckHealth = async () => {
    try {
      const res = await fetch("/api/photo-attendance/health", { cache: "no-store" });
      if (res.ok) {
        const json = await res.json();
        setServiceStatus({ online: Boolean(json.online), error: json.error });
      }
    } catch {
      setServiceStatus({
        online: false,
        error: "Unable to check Python face service status.",
      });
    }
  };

  const handleRunDemoScan = async () => {
    if (!customPhotoFile && !selectedScenePath) return;
    setScanning(true);
    setScanError(null);

    try {
      let res: Response;
      if (customPhotoFile || customRefFiles.length > 0) {
        const formData = new FormData();
        formData.append("dataset", activeDataset.key);
        if (customPhotoFile) {
          formData.append("file", customPhotoFile);
        } else {
          formData.append("scenePath", selectedScenePath);
        }
        for (const reference of customRefFiles) {
          formData.append("referenceFiles", reference.file);
          formData.append("referenceNames", reference.name);
        }
        res = await fetch("/api/photo-attendance/demo/scan", {
          method: "POST",
          body: formData,
        });
      } else {
        res = await fetch("/api/photo-attendance/demo/scan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dataset: activeDataset.key,
            scenePath: selectedScenePath,
          }),
        });
      }

      const json = await res.json();
      if (!res.ok) {
        if (res.status === 503) {
          setServiceStatus({ online: false, error: json.error });
        }
        setScanError(json.error ?? "Demo scan failed.");
        return;
      }
      setServiceStatus({ online: true });
      setScanResult(json as DemoScanPayload);
      setDecisions({});
      setManualVerifiedIds({});
    } catch {
      setServiceStatus({
        online: false,
        error: "Face recognition service is offline or unreachable.",
      });
      setScanError("Face recognition service is offline. Simulation controls stay safe.");
    } finally {
      setScanning(false);
    }
  };

  const handleSaveTemporaryMatches = () => {
    const matches =
      scanResult?.detections
        .flatMap((detection) => {
          if (!detection.candidate || decisions[detection.id] === "REJECTED") return [];
          return [
            {
              detectionId: detection.id,
              studentId: detection.candidate.studentId,
              displayName: detection.candidate.displayName,
              similarity: detection.similarity,
              cropDataUrl: detection.cropDataUrl,
            },
          ];
        }) ?? [];

    if (matches.length === 0) {
      setTemporarySaveError("There are no non-rejected matches to save.");
      setTemporarySaveMessage(null);
      return;
    }

    const save: TemporaryDemoSave = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      savedAt: new Date().toISOString(),
      datasetLabel: activeDataset.label,
      matches,
    };
    const nextSaves = [...temporarySaves, save];
    try {
      sessionStorage.setItem(TEMPORARY_SAVES_STORAGE_KEY, JSON.stringify(nextSaves));
      setTemporarySaves(nextSaves);
      setTemporarySaveMessage(`Saved ${matches.length} matching photo(s) for this browser tab.`);
      setTemporarySaveError(null);
    } catch {
      setTemporarySaveError(
        "Could not save temporary matches in this browser tab. Free session storage and try again."
      );
      setTemporarySaveMessage(null);
    }
  };

  const handleClearTemporaryMatches = () => {
    try {
      sessionStorage.removeItem(TEMPORARY_SAVES_STORAGE_KEY);
      setTemporarySaves([]);
      setTemporarySaveMessage("Temporary matches cleared.");
      setTemporarySaveError(null);
    } catch {
      setTemporarySaveError("Could not clear the temporary matches from this browser tab.");
      setTemporarySaveMessage(null);
    }
  };

  const candidateMatchesCount = useMemo(() => {
    if (!scanResult) return 0;
    return scanResult.detections.filter((d) => d.candidate !== null).length;
  }, [scanResult]);

  const likelyDetections = useMemo(() => {
    if (!scanResult) return [];
    return scanResult.detections.filter(
      (d) => d.status === "LIKELY" && !d.flaggedForReview && d.candidate !== null
    );
  }, [scanResult]);

  const visibleReviewDetections = useMemo(() => {
    if (!scanResult) return [];
    if (!reviewNonLikelyOnly) return scanResult.detections;
    return scanResult.detections.filter(
      (d) => !(d.status === "LIKELY" && !d.flaggedForReview && d.candidate !== null)
    );
  }, [scanResult, reviewNonLikelyOnly]);

  const simulation = useMemo(() => {
    const detections = scanResult?.detections ?? [];
    const suggestedPresent: Array<{ studentId: string; displayName: string; similarity: number }> = [];
    const needsReview: Array<{
      detectionId: string;
      studentId: string | null;
      displayName: string;
      similarity: number;
      reason: string | null;
    }> = [];
    const manuallyVerifiedMap = new Map<
      string,
      { studentId: string; displayName: string; source: string }
    >();

    for (const det of detections) {
      const decision = decisions[det.id];
      if (decision === "REJECTED") {
        continue;
      }

      if (decision === "CONFIRMED" && det.candidate) {
        manuallyVerifiedMap.set(det.candidate.studentId, {
          studentId: det.candidate.studentId,
          displayName: det.candidate.displayName,
          source: "Confirmed AI candidate",
        });
        continue;
      }

      if (det.status === "LIKELY" && !det.flaggedForReview && det.candidate) {
        if (reviewNonLikelyOnly) {
          manuallyVerifiedMap.set(det.candidate.studentId, {
            studentId: det.candidate.studentId,
            displayName: det.candidate.displayName,
            source: `Auto-marked LIKELY (${det.similarity.toFixed(3)})`,
          });
        } else {
          suggestedPresent.push({
            studentId: det.candidate.studentId,
            displayName: det.candidate.displayName,
            similarity: det.similarity,
          });
        }
      } else {
        needsReview.push({
          detectionId: det.id,
          studentId: det.candidate?.studentId ?? null,
          displayName: det.candidate?.displayName ?? "Unmatched Face",
          similarity: det.similarity,
          reason: det.reviewReason,
        });
      }
    }

    for (const stu of profiles) {
      if (manualVerifiedIds[stu.studentId] && !manuallyVerifiedMap.has(stu.studentId)) {
        manuallyVerifiedMap.set(stu.studentId, {
          studentId: stu.studentId,
          displayName: stu.displayName,
          source: "Verified from Not Detected",
        });
      }
    }

    const notDetected = profiles.filter((stu) => {
      if (manuallyVerifiedMap.has(stu.studentId)) return false;
      const activeNonRejectedMatch = detections.some(
        (d) => d.candidate?.studentId === stu.studentId && decisions[d.id] !== "REJECTED"
      );
      return !activeNonRejectedMatch;
    });

    return {
      suggestedPresent,
      needsReview,
      notDetected,
      manuallyVerified: Array.from(manuallyVerifiedMap.values()),
    };
  }, [scanResult, decisions, manualVerifiedIds, profiles, reviewNonLikelyOnly]);

  return (
    <DashboardShell role={actor.role} userName={actor.name} identifier={actor.identifier}>
      <div className="flex flex-col gap-6">
        {/* Top Nav + Heading */}
        <div className="flex flex-wrap items-center justify-between gap-4 border border-black/15 bg-white p-5">
          <div>
            <BracketLabel variant="bracket" className="text-[#3051A1]">
              UNCALIBRATED DEMO // ZERO DB WRITES
            </BracketLabel>
            <h1 className="mt-1 font-display text-2xl font-bold uppercase tracking-tight">
              AI PHOTO ATTENDANCE — DEMO MODE
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {datasetOptions.map((ds) => (
              <Button
                key={ds.key}
                type="button"
                size="sm"
                variant={ds.key === activeDataset?.key ? "default" : "outline"}
                onClick={() => handleSelectDataset(ds.key)}
              >
                {ds.label}
              </Button>
            ))}
            <Button variant="outline" size="sm" onClick={handleCheckHealth}>
              <RefreshCw className="size-3.5" />
              CHECK ENGINE
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link href={backHref}>
                <ArrowLeft className="size-3.5" />
                BACK TO DASHBOARD
              </Link>
            </Button>
          </div>
        </div>

        {/* Mandatory Honest Demo Warning */}
        <Card className="border-[#EE3834] bg-white">
          <CardContent className="flex items-start gap-3 p-4">
            <CornerFrame color="red" size="sm">
              <ShieldAlert className="size-4 text-[#EE3834]" />
            </CornerFrame>
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="red">UNCALIBRATED DEMO</Badge>
                <Badge variant="outline">THRESHOLDS: UNTUNED</Badge>
                <Badge variant="outline">ISOLATED FROM REAL TABLES</Badge>
              </div>
              <p className="text-sm text-[#0D0D0D]">
                <strong>Important notice:</strong>{" "}
                {activeDataset?.warning ??
                  "Demo data is isolated under services/face-attendance/demo-data/ and never writes to real database tables."}
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Friendly Offline Service Banner */}
        {!serviceStatus.online && (
          <Card className="border-black/20 bg-[#0D0D0D] text-white">
            <CardContent className="flex flex-wrap items-center justify-between gap-4 p-4">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 size-5 shrink-0 text-[#EE3834]" />
                <div>
                  <p className="font-display text-sm font-bold uppercase tracking-wider">
                    PYTHON FACE RECOGNITION SERVICE IS OFFLINE
                  </p>
                  <p className="mt-1 font-mono text-xs text-white/75">
                    {serviceStatus.error ??
                      "Expected FastAPI service on 127.0.0.1:8001. Manual attendance and all existing dashboards continue working normally."}
                  </p>
                </div>
              </div>
              <Badge variant="outline" className="border-white/30 text-white">
                SERVICE OFFLINE
              </Badge>
            </CardContent>
          </Card>
        )}

        {/* Counters */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Card className="bg-white">
            <CardContent className="flex items-center justify-between p-5">
              <div>
                <BracketLabel variant="comment">DEMO ROSTER</BracketLabel>
                <p className="mt-1 font-display text-3xl font-bold">
                  {scanResult ? scanResult.registeredProfiles : profiles.length}
                </p>
                <p className="font-mono text-[11px] uppercase text-[#6B7280]">
                  REGISTERED PROFILES
                </p>
              </div>
              <CornerFrame size="sm">
                <Users className="size-4 text-[#0D0D0D]" />
              </CornerFrame>
            </CardContent>
          </Card>

          <Card className="bg-white">
            <CardContent className="flex items-center justify-between p-5">
              <div>
                <BracketLabel variant="comment">YUNET DETECTOR</BracketLabel>
                <p className="mt-1 font-display text-3xl font-bold">
                  {scanResult ? scanResult.facesDetected : "—"}
                </p>
                <p className="font-mono text-[11px] uppercase text-[#6B7280]">
                  FACES DETECTED
                </p>
              </div>
              <CornerFrame size="sm" color="red">
                <Camera className="size-4 text-[#EE3834]" />
              </CornerFrame>
            </CardContent>
          </Card>

          <Card className="bg-white">
            <CardContent className="flex items-center justify-between p-5">
              <div>
                <BracketLabel variant="comment">SFACE MATCHING</BracketLabel>
                <p className="mt-1 font-display text-3xl font-bold">
                  {scanResult ? candidateMatchesCount : "—"}
                </p>
                <p className="font-mono text-[11px] uppercase text-[#6B7280]">
                  CANDIDATE MATCHES
                </p>
              </div>
              <CornerFrame size="sm">
                <UserCheck className="size-4 text-[#3051A1]" />
              </CornerFrame>
            </CardContent>
          </Card>
        </div>

        {/* Scene Selector, Custom Photo Upload & Runner */}
        <Card className="bg-white">
          <CardHeader className="border-b border-black/10">
            <BracketLabel variant="bracket" className="text-[#3051A1]">
              STEP 01 // PRESET SCENE OR UPLOAD YOUR OWN PHOTO
            </BracketLabel>
            <CardTitle className="mt-1">SCENE PREVIEW &amp; CUSTOM PHOTO SCAN</CardTitle>
            <CardDescription>
              Pick a preset capture or upload your own photo (decoded strictly in memory, never
              saved). Add up to {MAX_DEMO_REFERENCE_PHOTOS} single-face reference portraits to test
              matching.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-6 pt-5 lg:grid-cols-12">
            <div className="flex flex-col gap-4 lg:col-span-5">
              <div className="flex flex-col gap-2">
                {scenes.map((scene) => (
                  <Button
                    key={scene.id}
                    type="button"
                    variant={
                      !customPhotoFile && selectedScenePath === scene.relativePath
                        ? "default"
                        : "outline"
                    }
                    className="justify-start"
                    onClick={() => {
                      setCustomPhotoFile(null);
                      setSelectedScenePath(scene.relativePath);
                    }}
                  >
                    {scene.label}
                  </Button>
                ))}
              </div>

              <div className="flex flex-col gap-2 border border-black/15 bg-[#FAFAFA] p-3">
                <label
                  htmlFor="demo-custom-photo"
                  className="font-mono text-[11px] font-semibold uppercase"
                >
                  OR UPLOAD YOUR OWN PHOTO TO SCAN (MAX 12 MB)
                </label>
                <Input
                  id="demo-custom-photo"
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(e) => setCustomPhotoFile(e.target.files?.[0] ?? null)}
                />
                {customPhotoFile && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] text-[#3051A1]">
                      Selected: {customPhotoFile.name}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setCustomPhotoFile(null)}
                    >
                      CLEAR
                    </Button>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-2 border border-black/15 bg-[#FAFAFA] p-3">
                <label
                  htmlFor="demo-custom-ref"
                  className="font-mono text-[11px] font-semibold uppercase"
                >
                  OPTIONAL: ADD UP TO {MAX_DEMO_REFERENCE_PHOTOS} SINGLE-FACE REFERENCE PORTRAITS
                  (DEMO MEMORY ONLY)
                </label>
                <Input
                  id="demo-custom-ref"
                  type="file"
                  multiple
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    if (customRefFiles.length + files.length > MAX_DEMO_REFERENCE_PHOTOS) {
                      setScanError(`Choose no more than ${MAX_DEMO_REFERENCE_PHOTOS} reference portraits.`);
                      e.target.value = "";
                      return;
                    }
                    setScanError(null);
                    setCustomRefFiles((current) => [
                      ...current,
                      ...files.map((file) => ({
                        file,
                        name: file.name.replace(/\.[^.]+$/, "") || "Uploaded Portrait",
                      })),
                    ]);
                    e.target.value = "";
                  }}
                />
                {customRefFiles.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {customRefFiles.map((reference, index) => (
                      <div
                        key={`${reference.file.name}-${index}`}
                        className="flex items-center gap-2"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[#3051A1]">
                          {reference.file.name}
                        </span>
                        <Input
                          type="text"
                          value={reference.name}
                          onChange={(e) =>
                            setCustomRefFiles((current) =>
                              current.map((item, itemIndex) =>
                                itemIndex === index ? { ...item, name: e.target.value } : item
                              )
                            )
                          }
                          aria-label={`Reference name for ${reference.file.name}`}
                          placeholder="Display name"
                          className="max-w-48"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          aria-label={`Remove ${reference.file.name}`}
                          onClick={() =>
                            setCustomRefFiles((current) =>
                              current.filter((_, itemIndex) => itemIndex !== index)
                            )
                          }
                        >
                          <X className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                    <p className="font-mono text-[10px] text-[#6B7280]">
                      Each reference must contain exactly one detectable face.
                    </p>
                  </div>
                )}
              </div>

              <Button
                type="button"
                variant="destructive"
                size="lg"
                disabled={scanning || (!customPhotoFile && !selectedScenePath)}
                onClick={handleRunDemoScan}
              >
                <Upload className="size-4" />
                {scanning ? "ANALYZING PHOTO..." : "RUN DEMO FACE SCAN"}
              </Button>

              {scanError && (
                <p className="border border-[#EE3834] bg-[#EE3834]/5 p-3 font-mono text-xs text-[#EE3834]">
                  {scanError}
                </p>
              )}

              <Separator />

              <div>
                <p className="font-mono text-[11px] uppercase tracking-wider text-[#6B7280]">
                  DEMO GALLERY ({profiles.length} PORTRAITS)
                </p>
                <div className="mt-2 grid max-h-40 grid-cols-4 gap-2 overflow-y-auto border border-black/10 p-2">
                  {profiles.map((stu) => (
                    <div
                      key={stu.studentId}
                      className="flex flex-col items-center border border-black/10 bg-[#FAFAFA] p-1 text-center"
                    >
                      <img
                        src={`/api/photo-attendance/demo/asset?path=${encodeURIComponent(stu.referenceImage)}`}
                        alt={stu.displayName}
                        className="size-12 object-cover"
                      />
                      <span className="mt-1 font-mono text-[9px] font-semibold">
                        {stu.studentId}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="lg:col-span-7">
              {(customPhotoPreviewUrl || selectedScenePath) && (
                <div className="border border-black/15 bg-[#0D0D0D] p-2">
                  <img
                    src={
                      customPhotoPreviewUrl ??
                      `/api/photo-attendance/demo/asset?path=${encodeURIComponent(selectedScenePath)}`
                    }
                    alt="Selected demo classroom capture"
                    className="max-h-96 w-full object-contain"
                  />
                </div>
              )}
              <p className="mt-2 font-mono text-[11px] text-[#6B7280]">
                SOURCE:{" "}
                {customPhotoFile
                  ? `Uploaded in-memory file (${customPhotoFile.name})`
                  : selectedScenePath}{" "}
                // UNCALIBRATED DEMO ONLY
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Detected Face Review Cards */}
        <Card className="bg-white">
          <CardHeader className="border-b border-black/10">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <BracketLabel variant="bracket" className="text-[#EE3834]">
                  STEP 02 // UNCALIBRATED DEMO — REVIEW QUEUE
                </BracketLabel>
                <CardTitle className="mt-1">
                  {reviewNonLikelyOnly
                    ? "REVIEW NON-LIKELY FACES ONLY (LIKELY MARKED PRESENT)"
                    : "ALL DETECTED FACES & CANDIDATE MATCHES"}
                </CardTitle>
              </div>
              <label className="flex cursor-pointer items-center gap-2 border border-black/15 bg-[#FAFAFA] px-3 py-2 font-mono text-xs">
                <input
                  type="checkbox"
                  checked={reviewNonLikelyOnly}
                  onChange={(e) => setReviewNonLikelyOnly(e.target.checked)}
                />
                AUTO-MARK LIKELY PRESENT (REVIEW NON-LIKELY ONLY)
              </label>
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-5 pt-5">
            {!scanResult ? (
              <div className="border border-dashed border-black/20 p-8 text-center">
                <p className="font-mono text-xs uppercase text-[#6B7280]">
                  Run a demo scan above to inspect crops, similarity scores, and attendance
                  simulation.
                </p>
              </div>
            ) : (
              <>
                {reviewNonLikelyOnly && likelyDetections.length > 0 && (
                  <div className="border border-[#3051A1] bg-[#3051A1]/5 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-xs font-bold uppercase text-[#3051A1]">
                        LIKELY MATCHES — AUTO-MARKED PRESENT ({likelyDetections.length})
                      </span>
                      <Badge variant="blue">NO MANUAL REVIEW NEEDED UNLESS REJECTED</Badge>
                    </div>
                    <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
                      {likelyDetections.map((det) => {
                        const rejected = decisions[det.id] === "REJECTED";
                        return (
                          <div
                            key={det.id}
                            className="flex items-center justify-between gap-2 border border-black/10 bg-white p-2"
                          >
                            <div className="flex items-center gap-2 overflow-hidden">
                              <img
                                src={det.cropDataUrl}
                                alt={det.candidate?.displayName ?? det.id}
                                className="size-10 shrink-0 object-cover"
                              />
                              <div className="min-w-0">
                                <p className="truncate font-mono text-xs font-semibold">
                                  {det.candidate?.studentId}
                                </p>
                                <p className="font-mono text-[10px] text-[#6B7280]">
                                  {det.similarity.toFixed(3)} {rejected ? "• REJECTED" : "• PRESENT"}
                                </p>
                              </div>
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              variant={rejected ? "destructive" : "outline"}
                              onClick={() =>
                                setDecisions((prev) => {
                                  const next = { ...prev };
                                  if (next[det.id] === "REJECTED") {
                                    delete next[det.id];
                                  } else {
                                    next[det.id] = "REJECTED";
                                  }
                                  return next;
                                })
                              }
                            >
                              {rejected ? "RESTORE" : "REJECT"}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {visibleReviewDetections.length === 0 ? (
                  <div className="border border-dashed border-black/20 p-6 text-center font-mono text-xs text-[#6B7280]">
                    No non-LIKELY detections need manual review in this scan.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    {visibleReviewDetections.map((det) => {
                      const decision = decisions[det.id];
                      const bucketLabel =
                        det.status === "LIKELY"
                          ? "Likely"
                          : det.status === "NEEDS_REVIEW"
                            ? "Needs review"
                            : "Unknown";
                      const bucketBadge =
                        det.status === "LIKELY"
                          ? "blue"
                          : det.status === "NEEDS_REVIEW"
                            ? "red"
                            : "outline";

                      return (
                        <div
                          key={det.id}
                          className="flex flex-col gap-3 border border-black/15 bg-[#FAFAFA] p-4"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <Badge variant={bucketBadge}>{bucketLabel}</Badge>
                              <Badge variant="outline">UNCALIBRATED DEMO</Badge>
                              {det.flaggedForReview && (
                                <Badge variant="red">FLAGGED: DUPLICATE</Badge>
                              )}
                            </div>
                            <span className="font-mono text-xs font-semibold">
                              SCORE: {det.similarity.toFixed(3)}
                            </span>
                          </div>

                          <div className="grid grid-cols-2 gap-3">
                            <div className="border border-black/15 bg-white p-2">
                              <p className="mb-1 font-mono text-[10px] uppercase text-[#6B7280]">
                                DETECTED CROP
                              </p>
                              <img
                                src={det.cropDataUrl}
                                alt={`Detected crop ${det.id}`}
                                className="h-32 w-full object-cover"
                              />
                            </div>

                            <div className="border border-black/15 bg-white p-2">
                              <p className="mb-1 font-mono text-[10px] uppercase text-[#6B7280]">
                                REFERENCE PORTRAIT
                              </p>
                              {det.candidate ? (
                                <>
                                  <img
                                    src={det.candidate.referenceUrl}
                                    alt={det.candidate.displayName}
                                    className="h-32 w-full object-cover"
                                  />
                                  <p className="mt-1 truncate font-mono text-[11px] font-semibold">
                                    {det.candidate.studentId} — {det.candidate.displayName}
                                  </p>
                                </>
                              ) : (
                                <div className="flex h-32 items-center justify-center bg-black/5 font-mono text-[11px] text-[#6B7280]">
                                  NO MATCH ABOVE THRESHOLD
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2 border-t border-black/10 pt-3">
                            <span className="font-mono text-[11px] uppercase text-[#6B7280]">
                              STATUS:{" "}
                              <strong className="text-[#0D0D0D]">
                                {decision ?? "PENDING REVIEW"}
                              </strong>
                            </span>
                            <div className="flex gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant={decision === "CONFIRMED" ? "default" : "outline"}
                                disabled={!det.candidate}
                                onClick={() =>
                                  setDecisions((prev) => ({ ...prev, [det.id]: "CONFIRMED" }))
                                }
                              >
                                <Check className="size-3.5" />
                                CONFIRM
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant={decision === "REJECTED" ? "destructive" : "outline"}
                                onClick={() =>
                                  setDecisions((prev) => ({ ...prev, [det.id]: "REJECTED" }))
                                }
                              >
                                <X className="size-3.5" />
                                REJECT
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* Attendance SIMULATION (4 Categories) */}
        <Card className="bg-white">
          <CardHeader className="border-b border-black/10">
            <BracketLabel variant="bracket" className="text-[#3051A1]">
              STEP 03 // UNCALIBRATED DEMO — IN-MEMORY SIMULATION ONLY
            </BracketLabel>
            <CardTitle className="mt-1">
              ATTENDANCE SIMULATION (4 CATEGORIES — NO DATABASE WRITES)
            </CardTitle>
            <CardDescription>
              Undetected volunteers are never marked ABSENT automatically. Confirm candidates or
              manually verify remaining profiles to preview the ledger.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 pt-5 md:grid-cols-2 lg:grid-cols-4">
            <div className="border border-[#3051A1] bg-[#3051A1]/5 p-4">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-bold uppercase text-[#3051A1]">
                  SUGGESTED PRESENT
                </span>
                <Badge variant="blue">{simulation.suggestedPresent.length}</Badge>
              </div>
              <div className="mt-3 flex flex-col gap-2">
                {simulation.suggestedPresent.length === 0 ? (
                  <p className="font-mono text-[11px] text-[#6B7280]">
                    {reviewNonLikelyOnly
                      ? "Auto-included into Verified Present"
                      : "None"}
                  </p>
                ) : (
                  simulation.suggestedPresent.map((item) => (
                    <div key={item.studentId} className="border border-black/10 bg-white p-2">
                      <p className="text-xs font-medium">{item.displayName}</p>
                      <p className="font-mono text-[10px] text-[#6B7280]">
                        {item.studentId} • {item.similarity.toFixed(3)}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="border border-[#EE3834] bg-[#EE3834]/5 p-4">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-bold uppercase text-[#EE3834]">
                  NEEDS REVIEW
                </span>
                <Badge variant="red">{simulation.needsReview.length}</Badge>
              </div>
              <div className="mt-3 flex flex-col gap-2">
                {simulation.needsReview.length === 0 ? (
                  <p className="font-mono text-[11px] text-[#6B7280]">None</p>
                ) : (
                  simulation.needsReview.map((item) => (
                    <div key={item.detectionId} className="border border-black/10 bg-white p-2">
                      <p className="text-xs font-medium">{item.displayName}</p>
                      <p className="font-mono text-[10px] text-[#6B7280]">
                        {item.studentId ?? "UNKNOWN"} • {item.similarity.toFixed(3)}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="border border-black/20 bg-[#FAFAFA] p-4">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-bold uppercase">NOT DETECTED</span>
                <Badge variant="outline">{simulation.notDetected.length}</Badge>
              </div>
              <div className="mt-3 flex max-h-64 flex-col gap-2 overflow-y-auto">
                {simulation.notDetected.map((stu) => (
                  <div
                    key={stu.studentId}
                    className="flex items-center justify-between gap-2 border border-black/10 bg-white p-2"
                  >
                    <div>
                      <p className="text-xs font-medium">{stu.displayName}</p>
                      <p className="font-mono text-[10px] text-[#6B7280]">{stu.studentId}</p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setManualVerifiedIds((prev) => ({
                          ...prev,
                          [stu.studentId]: true,
                        }))
                      }
                    >
                      VERIFY
                    </Button>
                  </div>
                ))}
              </div>
            </div>

            <div className="border border-[#0D0D0D] bg-[#0D0D0D] p-4 text-white">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-bold uppercase">MANUALLY VERIFIED</span>
                <Badge variant="outline" className="border-white/30 text-white">
                  {simulation.manuallyVerified.length}
                </Badge>
              </div>
              <div className="mt-3 flex max-h-64 flex-col gap-2 overflow-y-auto">
                {simulation.manuallyVerified.length === 0 ? (
                  <p className="font-mono text-[11px] text-white/60">
                    Confirm a detection or verify a profile to populate.
                  </p>
                ) : (
                  simulation.manuallyVerified.map((item) => (
                    <div
                      key={item.studentId}
                      className="border border-white/15 bg-white/5 p-2"
                    >
                      <p className="text-xs font-medium text-white">{item.displayName}</p>
                      <p className="font-mono text-[10px] text-white/70">
                        {item.studentId} • {item.source}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="col-span-full border border-black/15 bg-[#FAFAFA] p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-mono text-xs font-bold uppercase">TEMPORARY MATCH SAVES</p>
                  <p className="mt-1 font-mono text-[11px] text-[#6B7280]">
                    Matching face crops stay in this tab's session storage only; they are never sent
                    to attendance records. Clear them here or when the browser session ends.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="default"
                    disabled={
                      !scanResult ||
                      !scanResult.detections.some(
                        (detection) =>
                          detection.candidate && decisions[detection.id] !== "REJECTED"
                      )
                    }
                    onClick={handleSaveTemporaryMatches}
                  >
                    <Save className="size-4" />
                    TEMPORARILY SAVE MATCHES
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={temporarySaves.length === 0}
                    onClick={handleClearTemporaryMatches}
                  >
                    CLEAR TEMPORARY SAVES
                  </Button>
                </div>
              </div>

              {temporarySaveMessage && (
                <p className="mt-3 font-mono text-xs text-[#3051A1]" role="status">
                  {temporarySaveMessage}
                </p>
              )}
              {temporarySaveError && (
                <p className="mt-3 font-mono text-xs text-[#EE3834]" role="alert">
                  {temporarySaveError}
                </p>
              )}

              {temporarySaves.length > 0 && (
                <div className="mt-4 flex flex-col gap-3">
                  {temporarySaves.map((save) => (
                    <div key={save.id} className="border border-black/10 bg-white p-3">
                      <p className="font-mono text-[11px] font-semibold uppercase">
                        {save.datasetLabel} • {new Date(save.savedAt).toLocaleString()} •{" "}
                        {save.matches.length} MATCHES
                      </p>
                      <div className="mt-2 flex flex-wrap gap-3">
                        {save.matches.map((match, index) => (
                          <div
                            key={`${save.id}-${match.detectionId}-${index}`}
                            className="flex items-center gap-2 border border-black/10 p-2"
                          >
                            <img
                              src={match.cropDataUrl}
                              alt={`Saved match for ${match.displayName}`}
                              className="size-12 object-cover"
                            />
                            <div>
                              <p className="text-xs font-medium">{match.displayName}</p>
                              <p className="font-mono text-[10px] text-[#6B7280]">
                                {match.studentId} • {match.similarity.toFixed(3)}
                              </p>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </DashboardShell>
  );
}
