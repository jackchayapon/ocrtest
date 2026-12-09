"use client";
import {PageHeader,Skeleton,StatusBanner} from "@/components/ConsoleUI";
import {t,userError} from "@/lib/i18n/th";
import {useEffect,useState} from "react";
import {getPipelines} from "@/lib/api";
import type {PipelineConfig} from "@/types";
import DynamicPipelineSettings from "@/components/DynamicPipelineSettings";

export default function PipelineSettingsPage() {
  const [pipelines, setPipelines] = useState<PipelineConfig[] | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    // A refresh after a change keeps the current list on screen (no skeleton flash).
    getPipelines()
      .then(result => { if (active) { setPipelines(result); setError(""); } })
      .catch(cause => { if (active) setError(cause instanceof Error ? userError(cause.message) : t("Could not load pipeline settings.")); });
    return () => { active = false; };
  }, [revision]);

  return (
    <div className="page-stack">
      <PageHeader title="ตั้งค่า Pipeline" />
      <p className="notice-banner" role="note">API Key ของ External Provider เก็บแบบเข้ารหัสบน Server · Internal Models ใช้ค่า environment ของ Backend · ห้ามใส่ Key ใน URL · การตั้งค่าใช้ร่วมกันทุกผู้ใช้</p>
      {error && <StatusBanner tone="error" onRetry={() => setRevision(v => v + 1)} retryLabel={t("Try again")}>{error}</StatusBanner>}
      {pipelines === null
        ? !error && <Skeleton rows={5} label={t("Loading pipeline settings…")} />
        : <DynamicPipelineSettings pipelines={pipelines} onChanged={() => setRevision(v => v + 1)} />}
    </div>
  );
}
