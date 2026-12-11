# CampusOS — AI Photo-Based Attendance System Guide

## 1. Architecture Overview

CampusOS separates web application state (Next.js 16 + Prisma + SQLite) from local biometric inference (Python 3.11 FastAPI + OpenCV YuNet/SFace):

```text
Browser (Faculty / Admin only)
   │  HTTPS/HTTP cookies (NextAuth v5 JWT)
   ▼
Next.js 16 App Router (127.0.0.1:3000)
   ├── UI Routes
   │   ├── /dashboard/admin/face-enrolment       (Admin consent & face enrolment)
   │   ├── /dashboard/faculty/photo-attendance   (Faculty upload, review & commit)
   │   └── /dashboard/faculty/photo-attendance/demo (Isolated synthetic demo)
   ├── API Routes (/api/photo-attendance/*)
   │   ├── AES-256-GCM embedding encryption in memory (src/modules/photo-attendance/crypto.ts)
   │   ├── Staging DB tables (AttendanceSession, AttendanceCapture, FaceProfile, AttendanceCandidate, AttendanceAuditLog)
   │   └── Mandatory teacher review -> single prisma.$transaction commit to AttendanceRecord
   │
   │  Loopback HTTP + constant-time X-Service-Token
   ▼
Python 3.11 FastAPI Service (127.0.0.1:8001)
   ├── Startup SHA-256 verification of ONNX weights (services/face-attendance/config.py)
   ├── GET  /health   (open status check)
   ├── POST /embed    (enforces single face, returns 128-D SFace embedding)
   └── POST /analyze  (YuNet + SFace matching, UNTUNED buckets, JPEG base64 crops)
```

Key design principles:
- **Advisory AI only**: No AI detection ever reaches `AttendanceRecord` without explicit teacher review and commit.
- **No silent absences**: Undetected faces remain **UNMARKED** unless the teacher explicitly marks them `ABSENT` or `PRESENT`.
- **Same-day conflict protection**: Existing `AttendanceRecord` rows for `(studentId, courseId, date)` are **skipped by default**. Overwrites happen only when explicitly selected per student and generate an `ATTENDANCE_OVERWRITTEN` `AttendanceAuditLog` entry.
- **Offline fallback**: When the Python service is stopped or unreachable, Next.js returns HTTP `503` cleanly without crashing, and manual attendance (`POST /api/faculty/attendance`) continues working normally.

---

## 2. How to Run Locally

### Terminal 1 — Python Face Service (`127.0.0.1:8001`)

```powershell
cd services/face-attendance
.\.venv\Scripts\python.exe app.py
```

Verify health: `curl http://127.0.0.1:8001/health` (returns `modelHashesVerified: true`, `device: "cpu"`, `thresholdStatus: "UNTUNED"`).

### Terminal 2 — CampusOS Next.js App

```powershell
npm run db:push
npm run dev
```

Open `http://localhost:3000/login` (seeded demo logins: `faculty1@campusos.edu`, `admin@campusos.edu`, `student1@campusos.edu` / `Campus@2026`).

### Demo scans without bundled assets

The optional `services/face-attendance/demo-data/` directory is git-ignored and may not be present after checkout. In that case, the demo provides an upload-only mode: classroom photos are still face-detected, and up to eight single-face reference portraits can be uploaded together to test matching. Reference portraits and classroom photos are processed in memory and are not written to the demo roster or attendance tables. At the final simulation step, non-rejected matched face crops can be saved temporarily in the current browser tab's session storage; they can be cleared there and are never committed to attendance records.

---

## 3. Environment Variables

Defined in `.env` (never committed; placeholders documented in `.env.example`):

| Variable | Purpose | Scope |
| :--- | :--- | :--- |
| `DATABASE_URL` | SQLite/Postgres Prisma connection string | Server only |
| `AUTH_SECRET` | NextAuth v5 JWT signing key | Server only |
| `AUTH_TRUST_HOST` | Trust local proxy/host header | Server only |
| `FACE_SERVICE_URL` | Python FastAPI base URL (default `http://127.0.0.1:8001`) | Server only |
| `FACE_SERVICE_TOKEN` | Shared secret sent in `X-Service-Token` header | Server ↔ Python service only |
| `FACE_ENCRYPTION_KEY` | 64-hex-char (or 32-byte base64) AES-256-GCM key for `FaceProfile.embeddingEncrypted` | Next.js server only |

> [!WARNING]
> **Deployment Warning (Vercel vs Campus Network)**: A public cloud deployment such as Vercel **cannot** reach a Python service running on `127.0.0.1:8001` on a developer laptop or behind a private campus LAN. For an actual college deployment, host the Next.js server and the Python FastAPI service on the **same campus machine or private institutional VPC/network** (still keeping the Python service bound to loopback or an internal private interface protected by `FACE_SERVICE_TOKEN`).

---

## 4. Model Licences & Integrity

Both weights are downloaded strictly from `opencv/opencv_zoo` into git-ignored `services/face-attendance/models/` and checked via SHA-256 on service startup:

| Component | File | Licence | Verified SHA-256 |
| :--- | :--- | :--- | :--- |
| **YuNet** (Detector) | `face_detection_yunet_2023mar.onnx` | **MIT License** | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| **SFace** (Recognizer) | `face_recognition_sface_2021dec.onnx` | **Apache License 2.0** | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |

- **Training Data Caveat**: OpenCV Zoo does not state the training dataset(s) used for SFace; the Apache License 2.0 covers the OpenCV code and model file weights, **not** the underlying training data.
- **Code Licence**: `opencv/opencv` and `opencv-python` are licensed under **Apache License 2.0**.

---

## 5. Privacy, Consent & Data Retention

- **Admin-Only Biometric Enrolment**: Only `ADMIN` users can enrol or revoke `FaceProfile` records. Enrolment requires an explicit consent checkbox and `consentAt` date, embeds 3–5 single-face images in memory, discards the reference photos immediately, and encrypts the resulting 128-D centroid with **AES-256-GCM** (`FACE_ENCRYPTION_KEY` never enters SQLite).
- **Revocation**: Calling `POST /api/photo-attendance/admin/profiles/[id]/revoke` sets `revokedAt`, wipes `embeddingEncrypted` (`""`), and writes `AttendanceAuditLog`.
- **Raw Photo & Crop Retention**:
  - Uploaded classroom photos are decoded in memory by Python (no raw photo saved by Python) and any temporary upload staging in `services/face-attendance/storage/raw-tmp/` is deleted in a `finally` block right after `/process`, setting `AttendanceCapture.purgedAt`.
  - Ephemeral face crops in `services/face-attendance/storage/crops/<sessionId>/` are served strictly to authorized faculty/admin with `Cache-Control: no-store` while `IN_REVIEW`, and are deleted on **Commit**, **Cancel**, or **24-hour stale session cleanup** (`cleanupStalePhotoSessions`), setting `AttendanceCandidate.cropPurgedAt`.
  - No image file path is ever stored in the database or persisted in `AttendanceAuditLog`.

---

## 6. UNTUNED Threshold Warning & Volunteer Calibration Plan

> [!IMPORTANT]
> **UNTUNED Thresholds**: `DETECTION_SCORE_THRESHOLD = 0.60`, `LIKELY_SIMILARITY_THRESHOLD = 0.42`, and `NEEDS_REVIEW_SIMILARITY_THRESHOLD = 0.30` in `services/face-attendance/config.py` and `src/modules/photo-attendance/rules.ts` are **conservative untuned placeholders**. Synthetic demo assets in `services/face-attendance/demo-data/` do **not** have verified ground-truth identity pairs and must never be used to claim model accuracy.

### Volunteer Calibration Plan (How to Measure Real Accuracy)
1. **Consent Collection**: Recruit consenting student volunteers; collect signed dated consent before capturing any real photos.
2. **Dataset Preparation** (stored outside git):
   - `gallery/<volunteer_id>/*.jpg`: 3–5 clear front-facing reference portraits per volunteer.
   - `probes/<volunteer_id>/*.jpg` and `probes/_unknown/*.jpg`: realistic classroom lighting/distance test crops plus non-enrolled impostor faces.
3. **Threshold Sweep**: Run the provided evaluation script:
   ```powershell
   services/face-attendance\.venv\Scripts\python.exe services/face-attendance\evaluate.py --data-dir path\to\volunteer-eval-set
   ```
4. **Calibrate & Document**: Inspect printed True Matches, False Matches (False Positives), and Missed Matches (False Negatives) across thresholds (`0.25`–`0.55`). Select `LIKELY` to minimize false matches and `NEEDS_REVIEW` to minimize missed matches, update `config.py` + `rules.ts`, and delete temporary evaluation photos after recording aggregate metrics.
