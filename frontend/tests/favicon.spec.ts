import { expect, test } from "@playwright/test";

// V-13: pages declare the OCRLab icon in the HTML the server sends, and the icon is served.
test("the app declares and serves its icon", async ({ request }) => {
  for (const path of ["/", "/analytics/calibration"]) {
    const html = await (await request.get(path)).text();
    const href = html.match(/<link rel="icon" href="([^"]+)"/)?.[1];
    expect(href, `icon link on ${path}`).toMatch(/^\/icon\.svg/);
    const response = await request.get(href!);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("image/svg+xml");
    expect(await response.text()).toContain("M7 12h10"); // the sidebar's ScanLine mark
  }
});
