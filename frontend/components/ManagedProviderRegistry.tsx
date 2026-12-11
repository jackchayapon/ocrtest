"use client";
import {useEffect, useState} from "react";
import {providerRequest, managedProviders, saveManagedProvider, setProviderEnabled} from "@/lib/external-providers";
import type {ExternalOCRProvider} from "@/types";
import {Skeleton, StatusBanner, Toggle} from "./ConsoleUI";
import {userError} from "@/lib/i18n/th";
import ManagedProviderForm from "./ManagedProviderForm";

const messageOf = (e: unknown, fallback: string) => e instanceof Error ? userError(e.message, (e as {status?: number}).status) : fallback;

export default function ManagedProviderRegistry({onChanged}: {onChanged: () => void}) {
  const [providers, setProviders] = useState<ExternalOCRProvider[] | null>(null);
  const [editing, setEditing] = useState<ExternalOCRProvider | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    managedProviders().then(values => {if (active) {setProviders(values); setError("");}})
      .catch(error => {if (active) setError(messageOf(error, "โหลด Provider ไม่สำเร็จ"));});
    return () => {active = false;};
  }, [revision]);
  /** Optimistic toggle with rollback. Sends the revision we saw so a concurrent edit is not overwritten. */
  async function toggle(provider: ExternalOCRProvider, next: boolean) {
    if (toggling) return;
    const update = (enabled: boolean, revision?: number) => setProviders(list => list?.map(p => p.id === provider.id ? {...p, enabled, ...(revision !== undefined ? {revision} : {})} : p) ?? list);
    update(next); setToggling(provider.id); setError("");
    try {
      const saved = await setProviderEnabled(provider.id, next, provider.revision);
      update(saved.enabled ?? next, saved.revision);
      onChanged(); // dependent pipelines' availability changes
    } catch (e) {
      update(!!provider.enabled);
      setError(`เปลี่ยนสถานะ Provider “${provider.name}” ไม่สำเร็จ · ${messageOf(e, "ลองใหม่อีกครั้ง")}`);
      if ((e as {status?: number}).status === 409) setRevision(value => value + 1);
    } finally {setToggling(null);}
  }
  return <section className="ui-card" aria-label="จัดการ External Providers">
    <div className="ui-card-head"><h2>External Providers</h2></div>
    <div className="ui-card-body space-y-3">
      {error && <StatusBanner tone="error" onRetry={() => setRevision(value => value + 1)}>{error}</StatusBanner>}
      {providers === null && !error && <Skeleton rows={2} label="กำลังโหลด Provider…"/>}
      {providers?.length === 0 && <div className="rounded-lg border border-dashed p-4 text-sm text-slate-700" data-testid="providers-empty">
        <p className="font-medium">ยังไม่มี External Provider ที่บันทึกในระบบ</p>
        <p>เพิ่มได้จาก “เพิ่ม Pipeline” → แหล่งโมเดล “โมเดลภายนอก (External OCR API)”</p>
      </div>}
      {providers?.map(provider => <div key={provider.id} className="rounded-lg border border-[var(--line)] p-4 space-y-2" data-testid="provider-card" data-enabled={!!provider.enabled}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium">{provider.name} · {provider.enabled ? "เปิดใช้งาน" : "ปิดใช้งาน"}</p>
          <Toggle checked={!!provider.enabled} pending={toggling === provider.id} disabled={busy || !!editing}
            label={`เปิด/ปิด Provider ${provider.name}`} onChange={next => void toggle(provider, next)}/>
        </div>
        <p className="break-all ui-meta">{provider.endpoint}</p>
        <p className="ui-meta">{provider.response_adapter} · {provider.auth_mode === "none" ? "ไม่ใช้ API Key" : provider.api_key_configured ? "ตั้งค่า API Key แล้ว" : "ยังไม่มี API Key"}{!provider.enabled && " · Pipeline ที่ใช้ Provider นี้ถูกซ่อนจากหน้าเลือก Pipeline"}</p>
        <div className="flex flex-wrap gap-2"><button className="button secondary small" disabled={busy || toggling === provider.id} onClick={() => {setEditing(provider); setRemove(null);}}>แก้ไข Provider {provider.name}</button><button className="button secondary small" disabled={busy || toggling === provider.id} onClick={() => {setRemove(provider.id); setEditing(null);}}>ลบ Provider {provider.name}</button></div>
        {remove === provider.id && <div className="space-y-2"><p>ยืนยันลบ Provider “{provider.name}”? ต้องย้ายหรือลบ Pipeline ที่อ้างถึงก่อน</p><div className="flex gap-2"><button className="button secondary" disabled={busy} onClick={() => setRemove(null)}>ยกเลิกการลบ</button><button className="button primary" disabled={busy} onClick={async () => {
          setBusy(true); setError("");
          try {await providerRequest(`/external-providers/${provider.id}`, undefined, "DELETE"); setRemove(null); setRevision(value => value+1); onChanged();}
          catch (error) {setError(messageOf(error, "ลบไม่สำเร็จ"));}
          finally {setBusy(false);}
        }}>ยืนยันลบ Provider</button></div></div>}
      </div>)}
      {editing && <ManagedProviderForm key={editing.id} provider={editing} onCancel={() => setEditing(null)} onSubmit={async data => {
        await saveManagedProvider(data, editing.id); setEditing(null); setRevision(value => value+1); onChanged();
      }}/>}
    </div>
  </section>;
}
