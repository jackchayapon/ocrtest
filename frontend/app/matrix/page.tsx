"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { getAnalyticsDashboard, getHistory, getComparison, getMatrix, getPipelines } from "@/lib/api";
import { useComparisonDisplay } from "@/lib/analytics-scope";
import {BestCerBadge, testMinimumCer, latestTestRun, isMinimumCer} from "@/components/BestCer";
import {currentComparisonNames} from "@/lib/comparison-identity";
import {ByType} from "@/components/ComparisonDecision";
import { ComparisonHero, PipelineRanking, DocumentTypeWinners, PipelineSideBySide } from "@/components/ComparisonDashboard";
import { ComparisonSummary } from "@/components/ComparisonSummary";
import { ContractCohortNotice } from "@/components/AnalyticsKpis";
import { contractLabel, runContract } from "@/lib/evaluation-contract";
import type {Comparison} from "@/types/comparison";
import { pipelineLabel, userError } from "@/lib/i18n/th";
import type {
  AnalyticsSummary,
  TestCase,
  PipelineConfig,
  MatrixRow,
} from "@/types";
import { percent } from "@/components/MatrixTable";
import {
  LoadingState,
  EmptyState,
} from "@/components/ConsoleUI";
type Dashboard = { revision: number; contract: 1 | 2; error: string; summary: AnalyticsSummary | null; decision: Comparison | null; configs: PipelineConfig[]; matrix: MatrixRow[] };
const COHORT_UNAVAILABLE = "เซิร์ฟเวอร์ที่ตอบกลับไม่ได้ระบุว่าเป็นผลของ Evaluation Contract v2 (อาจเป็นเวอร์ชันก่อนหน้าระหว่างการอัปเดตระบบ) จึงไม่แสดงตัวเลข เพื่อไม่ให้ผลของสัญญาอื่นถูกแสดงเป็น v2";
type HistoryPage = { key: string; error: string; cases: TestCase[]; hasNext: boolean };
export default function MatrixPage() {
  const display = useComparisonDisplay();
  const detailed = display.mode === "detailed", contract = display.contract;
  const [dashboard, setDashboard] = useState<Dashboard>({ revision: -1, contract: 1, error: "", summary: null, decision: null, configs: [], matrix: [] });
  const [history, setHistory] = useState<HistoryPage>({ key: "", error: "", cases: [], hasNext: false });
  const [chosenPair,setChosenPair]=useState<[string,string]|null>(null);
  const [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0);
  const historyKey = `${revision}:${offset}`;

  useEffect(()=>{
    const refresh=()=>setRevision(n=>n+1);
    window.addEventListener("focus",refresh);
    return()=>window.removeEventListener("focus",refresh);
  },[]);
  // Both modes: one bounded dashboard bundle and the pipeline list.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    // One Evaluation Contract cohort per load. v1 is the server default, so a v1 request is
    // unchanged; results of the other contract are counted separately, never averaged in.
    const cohort = contract === 2 ? { contract_version: 2 as const } : {};
    Promise.all([getAnalyticsDashboard(cohort, controller.signal), getPipelines()])
      .then(async ([s, config]) => {
        if (!active) return;
        // A server from before Evaluation Contract v2 ignores contract_version and answers with
        // every result it has, without saying which cohort that is. Such an answer is not shown
        // under the v2 label (a newer page can meet an older server while a release rolls out).
        if (contract === 2 && s.contract_version !== 2) {
          setDashboard({ revision, contract, error: COHORT_UNAVAILABLE, summary: null, decision: null, configs: config, matrix: [] });
          return;
        }
        // Older servers ignore dashboard=true. Keep rolling-version compatibility.
        const [d, m] = s.comparison && s.matrix
          ? [s.comparison, s.matrix]
          : await Promise.all([getComparison(cohort, false, controller.signal), getMatrix(cohort, controller.signal)]);
        // Current names/settings are authoritative. Historical identities retain their saved names.
        if (active) setDashboard({ revision, contract, error: "", summary: s, decision: currentComparisonNames(d,config), configs: config, matrix: m });
      })
      .catch((e) => {
        if (active) setDashboard(current => ({ ...current, revision, contract, error: userError(e.message) }));
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [revision, contract]);
  // Detailed mode only: one page of history for the side-by-side examples and the per-test table.
  useEffect(() => {
    if (!detailed) return;
    let active = true;
    const controller = new AbortController();
    getHistory({ limit: 21, offset }, controller.signal)
      .then((h) => {
        if (active) setHistory({ key: historyKey, error: "", cases: h.slice(0, 20), hasNext: h.length > 20 });
      })
      .catch((e) => {
        if (active) setHistory(current => ({ ...current, key: historyKey, error: userError(e.message) }));
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [detailed, offset, historyKey]);
  const { summary, decision, configs, matrix } = dashboard, { cases, hasNext } = history;
  const loading = dashboard.revision !== revision || dashboard.contract !== contract || (detailed && history.key !== historyKey);
  // A failure belongs to the load that produced it; it is not shown while the next one runs.
  const error = loading ? "" : dashboard.error || (detailed ? history.error : "");
  const visible = cases;
  // The per-test table shows each latest run's own CER. A run scored under the other contract is
  // not shown as a number here and takes no part in the row's lowest-CER mark.
  // Same rule as the server (MatrixService.run_contract). A run without a score has no contract and
  // is shown as it is (not tested, failed or no Ground Truth).
  const otherContract = (c: TestCase, run: ReturnType<typeof latestTestRun>) => run?.status === "success" && run.metrics?.cer != null && runContract(c, run) !== contract;
  const selected = decision?.pipelines ?? [];
  const identities=decision?.pipelines??[];
  const defaults:[string,string]=[decision?.overall.recommendation??decision?.overall.ranking[0]?.pipeline_id??identities[0]?.pipeline_id??"",decision?.overall.ranking[1]?.pipeline_id??identities[1]?.pipeline_id??""];
  const pair:[string,string]=chosenPair&&chosenPair.every(id=>identities.some(p=>p.pipeline_id===id))?chosenPair:defaults;
  const compare=(id?:string)=>{
    if(id)setChosenPair([id,identities.find(p=>p.pipeline_id!==id)?.pipeline_id??""]);
    document.getElementById("compare-results")?.scrollIntoView({behavior:"smooth"});
  };
  return (
    <div className="page-stack comparison-page">
      <div className="comparison-top"><div><h1>เปรียบเทียบ OCR Pipeline</h1><p>เปรียบเทียบ OCR Pipeline จากผลทดสอบบนเอกสารจริง</p></div></div>
      <div className="comparison-section-head"><div role="tablist" aria-label="ระดับรายละเอียด" className="comparison-tabs"><button role="tab" aria-selected={!detailed} onClick={()=>display.setMode("summary")}>สรุป</button><button role="tab" aria-selected={detailed} onClick={()=>display.setMode("detailed")}>ละเอียด</button></div><div className="comparison-head-actions"><label className="contract-select">สัญญาการประเมิน<select className="select" value={contract} onChange={(e)=>display.update("contract",e.target.value==="2"?"2":"")}><option value="1">Evaluation Contract v1 (ค่าเริ่มต้น)</option><option value="2">Evaluation Contract v2 (จับคู่ทั้งภาพ)</option></select></label><button className="button secondary" disabled={loading} onClick={()=>setRevision(n=>n+1)}><RefreshCw size={16}/>รีเฟรช</button></div></div>
      {!loading && summary && <ContractCohortNotice summary={summary}/>}
      {detailed && <div className="comparison-section-head"><div role="tablist" aria-label="มุมมองการเปรียบเทียบ" className="comparison-tabs"><button role="tab" aria-selected={display.view === "overall"} onClick={()=>display.update("view","overall")}>สรุปผล</button><button role="tab" aria-selected={display.view === "by-type"} onClick={()=>display.update("view","by-type")}>ตามประเภทเอกสาร</button></div><Link className="button secondary small" href="/analytics/calibration">ความเชื่อมั่นเทียบความถูกต้อง</Link></div>}
      {error && (
        <div className="error-banner" role="alert">
          ไม่สามารถโหลดผลเปรียบเทียบได้: {error}{" "}
          <button
            className="button small"
            onClick={() => setRevision((n) => n + 1)}
          >
            ลองใหม่
          </button>
        </div>
      )}
      {loading ? (
        <LoadingState label="กำลังโหลดผลเปรียบเทียบ…" />
      ) : (
        !error && (!detailed ? (
          decision && <ComparisonSummary data={decision} rows={matrix} onDetailed={()=>display.setMode("detailed")}/>
        ) : (
          <>
            {decision && (display.view === "overall" ? <>
              <ComparisonHero data={decision} rows={matrix} onCompare={()=>compare()}/>
              <div className="comparison-main-grid"><PipelineRanking data={decision} configs={configs} rows={matrix} onCompare={compare}/><DocumentTypeWinners data={decision} onAll={()=>display.update("view","by-type")}/></div>
              <PipelineSideBySide key={`${offset}:${contract}`} data={decision} cases={cases} contract={contract} pair={pair} setPair={setChosenPair} hasNext={hasNext} onNextPage={()=>setOffset(n=>n+20)}/>
            </> : <ByType data={decision}/>)}
            <details className="panel panel-body"><summary className="cursor-pointer font-semibold">เปรียบเทียบรายชุดทดสอบ</summary>
            <p className="filter-note">สีเขียวแสดง CER ต่ำสุดในแถว ไม่ใช่ผู้ชนะโดยรวม</p>
            {cases.length ? (
              <section className="panel">
                <div className="panel-header">
                  <div>
                    <h2>เปรียบเทียบรายชุดทดสอบ</h2>
                    <p className="filter-note">
                      ผลล่าสุดต่อ Pipeline · ช่องที่ไม่มี Ground Truth แสดง —
                    </p>
                  </div>
                </div>
                {visible.length ? (
                  <div
                    className="table-wrap"
                    tabIndex={0}
                    role="region"
                    aria-label="ตารางข้อมูล เลื่อนแนวนอนเพื่อดูคอลัมน์เพิ่มเติม"
                  >
                    <table
                      className="data-table"
                      style={{ minWidth: 900 }}
                      aria-label="เปรียบเทียบรายชุดทดสอบ"
                    >
                      <thead>
                        <tr>
                          <th scope="col">เอกสาร / หน้า</th>
                          {selected.map((p) => (
                            <th scope="col" key={p.pipeline_id}>
                              {pipelineLabel(p.pipeline_id, p.pipeline_name)}{p.retired && <span className="badge neutral">เก็บถาวร</span>}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {visible.map((c) => {
                          const best = testMinimumCer(c, selected.map(p => p.pipeline_id).filter(id => !otherContract(c, latestTestRun(c, id))));
                          return (
                          <tr key={c.id}>
                            <td>
                              <Link
                                className="row-title"
                                href={`/test/${c.id}`}
                              >
                                {c.document.filename}
                              </Link>
                              <span className="row-meta">
                                หน้า {c.page_number ?? 1} ·{" "}
                                {c.ground_truth_raw === null
                                  ? "รอ Ground Truth"
                                  : "มี Ground Truth"}
                              </span>
                            </td>
                            {selected.map((p) => {
                              const r = latestTestRun(c, p.pipeline_id);
                              const isBest = r?.status === "success" && !otherContract(c, r) && isMinimumCer(r.metrics?.cer, best.minimum);
                              return (
                                <td key={p.pipeline_id} className={isBest ? "comparison-cer-best" : r?.status === "error" ? "comparison-cer-error" : !r || r.metrics?.cer == null ? "comparison-cer-missing" : undefined}>
                                  {!r ? (
                                    <span className="muted">ยังไม่ทดสอบ</span>
                                  ) : r.status === "error" ? (
                                    <span className="badge error">ประมวลผลไม่สำเร็จ</span>
                                  ) : otherContract(c, r) ? (
                                    <span className="muted" data-testid="other-contract-result">ประเมินด้วย Evaluation Contract {contractLabel(runContract(c, r))} · ไม่เทียบในมุมมองนี้</span>
                                  ) : (
                                    <>
                                      <strong>
                                        CER ของชุดทดสอบนี้ {percent(r.metrics?.cer)}
                                        {isBest && <BestCerBadge tied={best.tied}/>}
                                      </strong>
                                      <span className="row-meta">
                                        WER {percent(r.metrics?.wer)} · Exact{" "}
                                        {r.metrics
                                          ? r.metrics.exact_match
                                            ? "ใช่"
                                            : "ไม่ใช่"
                                          : "—"}
                                      </span>
                                      <span className="row-meta">
                                        {r.processing_time_ms ?? "—"} ms ·
                                        Confidence {percent(r.confidence)}
                                      </span>
                                    </>
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        );})}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    title="ไม่มีชุดทดสอบตามตัวกรองในหน้านี้"
                    description="ลองล้างการค้นหา หรือเปลี่ยนหน้าตาราง"
                  />
                )}
                <div className="table-footer">
                  <span>
                    หน้า {offset / 20 + 1} · แสดง {visible.length} รายการในหน้านี้ จาก {summary?.history_cases ?? "—"} ชุดที่เคยรัน
                  </span>
                  <div>
                    <button
                      className="button secondary"
                      disabled={!offset}
                      onClick={() => setOffset((n) => Math.max(0, n - 20))}
                    >
                      ก่อนหน้า
                    </button>
                    <button
                      className="button secondary"
                      disabled={!hasNext}
                      onClick={() => setOffset((n) => n + 20)}
                    >
                      ถัดไป
                    </button>
                  </div>
                </div>
              </section>
            ) : (
              <section className="panel">
                <EmptyState
                  title="ยังไม่มีผลสำหรับเปรียบเทียบ"
                  description="รัน OCR และบันทึก Ground Truth เพื่อเริ่มเปรียบเทียบความแม่นยำ"
                  action={
                    <Link className="button primary" href="/">
                      เริ่มทดสอบ OCR
                    </Link>
                  }
                />
              </section>
            )}
            <p className="filter-note">
              CER / WER / เวลา: ต่ำดีกว่า · Exact Match / Confidence: สูงดีกว่า
              · เปรียบเทียบจำนวนตัวอย่างเสมอ โดยเฉพาะเมื่อ Pipeline
              มีผลสำเร็จไม่เท่ากัน
            </p>
            </details>
          </>
        ))
      )}
    </div>
  );
}
