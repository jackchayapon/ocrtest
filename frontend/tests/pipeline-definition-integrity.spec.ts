import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

// Real browser, real backend, real database: what the Settings editor persists for every
// pipeline shape the backend supports. Saving without touching the model selection must leave
// the stored definition exactly as it was; only an explicit new selection may change it.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";

type Model = { id: string; kind: "det" | "rec"; source: string; version: string; weight: string };
type Stored = Record<string, unknown> & { pipeline_id: string; name: string; enabled: boolean };
type Catalog = { customDet: string; customRec: string; officialDet: string; officialRec: string };

const definition = (p: Stored) => ({
  source: p.source,
  execution_mode: p.execution_mode,
  det_model_id: p.det_model_id,
  rec_model_id: p.rec_model_id,
  integrated_options: p.integrated_options,
  engine: p.engine,
  endpoint: p.endpoint,
  query_params: p.query_params,
  request_format: p.request_format,
  file_field_name: p.file_field_name,
});

const shapes: { label: string; body: (m: Catalog) => Record<string, unknown> }[] = [
  {
    label: "custom DET + REC",
    body: (m) => ({ source: "custom", execution_mode: "det_rec", det_model_id: m.customDet, rec_model_id: m.customRec }),
  },
  {
    label: "custom REC only",
    body: (m) => ({ source: "custom", execution_mode: "rec", rec_model_id: m.customRec }),
  },
  {
    label: "custom integrated with registered weights",
    body: () => ({ source: "custom", execution_mode: "integrated", version: "6", det_weight: "baseline", rec_weight: "thai_ft_v2" }),
  },
  {
    label: "custom integrated without a registered match",
    body: () => ({ source: "custom", execution_mode: "integrated", version: "5", det_weight: "thai_ft_v1", rec_weight: "thai_ft_v1" }),
  },
  {
    label: "official integrated with explicit versions",
    body: () => ({
      source: "official", execution_mode: "integrated", paddle_model_defaults: false,
      det_version: "5", rec_version: "6", det_weight: "baseline", rec_weight: "baseline",
    }),
  },
  {
    label: "official integrated on Gateway defaults",
    body: () => ({ source: "official", execution_mode: "integrated", paddle_model_defaults: true }),
  },
  {
    label: "official DET + REC",
    body: (m) => ({ source: "official", execution_mode: "det_rec", det_model_id: m.officialDet, rec_model_id: m.officialRec }),
  },
  {
    label: "official REC only",
    body: (m) => ({ source: "official", execution_mode: "rec", rec_model_id: m.officialRec }),
  },
];

async function catalog(request: APIRequestContext): Promise<Catalog> {
  const models: Model[] = await (await request.get(`${api}/api/pipelines/models?fresh=true`)).json();
  const pick = (source: string, kind: string) => {
    const model = models.find((m) => m.source === source && m.kind === kind);
    expect(model, `${source} ${kind} model in the registry`).toBeTruthy();
    return model!.id;
  };
  return {
    customDet: pick("custom", "det"), customRec: pick("custom", "rec"),
    officialDet: pick("official", "det"), officialRec: pick("official", "rec"),
  };
}

const stored = async (request: APIRequestContext, id: string): Promise<Stored> =>
  (await request.get(`${api}/api/pipelines/${id}`)).json();

const cardOf = (page: Page, name: string) =>
  page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });

async function openEditor(page: Page, name: string) {
  await page.goto("/settings/pipelines");
  const card = cardOf(page, name);
  await card.getByRole("button", { name: "แก้ไข", exact: true }).click();
  await expect(card.getByLabel("ชื่อ Pipeline", { exact: true })).toHaveValue(name);
  return card;
}

async function save(card: ReturnType<typeof cardOf>) {
  const saveButton = card.getByRole("button", { name: "บันทึก Pipeline", exact: true });
  await saveButton.click();
  // The editor closes only after the server accepted the save.
  await expect(saveButton).toHaveCount(0);
}

for (const shape of shapes) {
  test(`settings editor keeps the stored definition: ${shape.label}`, async ({ page, request }) => {
    const name = `Integrity ${randomUUID().slice(0, 8)}`;
    const created = await request.post(`${api}/api/pipelines`, {
      data: { name, ...shape.body(await catalog(request)) },
    });
    expect(created.status(), await created.text()).toBe(201);
    const before: Stored = await created.json();
    try {
      // 1. Open and save without touching anything.
      await save(await openEditor(page, name));
      const unchanged = await stored(request, before.pipeline_id);
      expect(definition(unchanged)).toEqual(definition(before));
      expect(unchanged.name).toBe(name);
      expect(unchanged.enabled).toBe(true);

      // 2. Change only the name and the availability switch.
      const renamed = `${name} renamed`;
      const card = await openEditor(page, name);
      await card.getByLabel("ชื่อ Pipeline", { exact: true }).fill(renamed);
      await card.getByLabel("เปิดใช้งานสำหรับทดสอบ OCR", { exact: true }).uncheck();
      await save(cardOf(page, name));
      const edited = await stored(request, before.pipeline_id);
      expect(definition(edited)).toEqual(definition(before));
      expect(edited.name).toBe(renamed);
      expect(edited.enabled).toBe(false);

      // 3. The card reads the same definition back after a reload.
      await page.reload();
      await expect(cardOf(page, renamed).getByText("ปิดใช้งานสำหรับทดสอบ OCR", { exact: true })).toBeVisible();
      expect(definition(await stored(request, before.pipeline_id))).toEqual(definition(before));
    } finally {
      expect((await request.delete(`${api}/api/pipelines/${before.pipeline_id}`)).status()).toBe(204);
    }
  });
}

test("settings editor converts an older custom pipeline only after an explicit new model selection", async ({ page, request }) => {
  const name = `Integrity ${randomUUID().slice(0, 8)}`;
  const models = await catalog(request);
  const created = await request.post(`${api}/api/pipelines`, {
    data: { name, source: "custom", execution_mode: "rec", rec_model_id: models.customRec },
  });
  expect(created.status(), await created.text()).toBe(201);
  const before: Stored = await created.json();
  try {
    const card = await openEditor(page, name);
    const form = card.locator("form[data-execution-mode]");
    // Nothing selected yet: no conversion is announced and the stored type is shown.
    await expect(form).toHaveAttribute("data-stored-execution-mode", "rec");
    await expect(card.getByTestId("definition-change-notice")).toHaveCount(0);
    const det = card.getByRole("group", { name: "2. Text Detection", exact: true });
    await det.getByRole("combobox", { name: "Model version", exact: true }).selectOption({ index: 1 });
    await det.getByRole("combobox", { name: "Weight / โมเดล", exact: true }).selectOption({ index: 1 });
    // The user is told before saving that the call path will change.
    await expect(card.getByTestId("definition-change-notice")).toBeVisible();
    await save(card);
    const after = await stored(request, before.pipeline_id);
    expect(after.execution_mode).toBe("det_rec");
    expect(after.det_model_id).toBeTruthy();
    expect(after.rec_model_id).toBe(models.customRec);
    expect(after.source).toBe("custom");
  } finally {
    expect((await request.delete(`${api}/api/pipelines/${before.pipeline_id}`)).status()).toBe(204);
  }
});
