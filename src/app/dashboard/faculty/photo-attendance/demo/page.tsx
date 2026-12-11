import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { PhotoAttendanceDemoClient } from "@/components/photo-attendance/PhotoAttendanceDemoClient";
import { loadDemoDataset } from "@/modules/photo-attendance/demo-dataset";
import { getFaceServiceClient } from "@/modules/photo-attendance/service-client";

export default async function PhotoAttendanceDemoPage() {
  const session = await auth();
  if (!session?.user) {
    redirect("/login");
  }
  if (session.user.role !== "FACULTY" && session.user.role !== "ADMIN") {
    redirect("/dashboard/student");
  }

  const [volunteersDataset, syntheticDataset, health] = await Promise.all([
    loadDemoDataset("volunteers"),
    loadDemoDataset("synthetic"),
    getFaceServiceClient().checkHealth(),
  ]);

  const datasets = [volunteersDataset, syntheticDataset].filter(
    (d) => d.scenes.length > 0
  );

  return (
    <PhotoAttendanceDemoClient
      actor={{
        role: session.user.role,
        name: session.user.name,
        identifier: session.user.identifier,
      }}
      datasets={datasets}
      initialServiceStatus={
        health.online ? { online: true } : { online: false, error: health.error }
      }
    />
  );
}
