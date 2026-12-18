import { getAdminSession } from "../../_shared/admin-session.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});

export async function onRequestGet({ request, env }) {
  try {
    const session = await getAdminSession(request, env);
    if (!session) return json({ error: "Unauthorized" }, 401);
    const row = await env.DB.prepare(
      "SELECT enabled, updated_at FROM crm_integration_settings WHERE id = 1"
    ).first();
    return json({ enabled: Number(row?.enabled || 0) === 1, updated_at: row?.updated_at || null });
  } catch (error) {
    console.error("[admin/crm-connection GET]", error);
    return json({ error: "Could not load CRM connection status." }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const session = await getAdminSession(request, env);
    if (!session || session.role === "doctor") return json({ error: "Only an administrator can change the CRM connection." }, 403);
    const body = await request.json();
    if (typeof body.enabled !== "boolean") return json({ error: "A valid enabled value is required." }, 400);
    await env.DB.prepare(
      "INSERT INTO crm_integration_settings (id, enabled, updated_at, updated_by) VALUES (1, ?, CURRENT_TIMESTAMP, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP, updated_by = excluded.updated_by"
    ).bind(body.enabled ? 1 : 0, String(session.username || "admin")).run();
    return json({ success: true, enabled: body.enabled });
  } catch (error) {
    console.error("[admin/crm-connection POST]", error);
    return json({ error: "Could not update CRM connection." }, 500);
  }
}
