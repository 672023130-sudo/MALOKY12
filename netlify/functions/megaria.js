const crypto = require("node:crypto");
const response = (statusCode, data) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  },
  body: JSON.stringify(data),
});
const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status });
};
const uuid = (v) => {
  if (
    typeof v !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
  )
    fail("ID tidak valid");
  return v;
};
const txt = (v, n, empty = false) => {
  if (typeof v !== "string" || v.length > n || (!empty && !v.trim()))
    fail("Teks tidak valid");
  return v.trim();
};
const money = (v) => {
  if (!Number.isSafeInteger(v) || v < 0 || v > 999999999999)
    fail("Nominal tidak valid");
  return v;
};
const equal = (a, b) =>
  crypto.timingSafeEqual(
    crypto.createHash("sha256").update(a).digest(),
    crypto.createHash("sha256").update(b).digest(),
  );
exports.handler = async (event) => {
  try {
    const base = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
    const key = process.env.SUPABASE_SECRET_KEY,
      password = process.env.MEGARIA_EDIT_PASSWORD;
    if (
      !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(base) ||
      !key ||
      !password ||
      password.length < 12
    )
      fail("Konfigurasi server belum lengkap.", 503);
    async function request(path, method = "GET", body, extra = {}) {
      const headers = { apikey: key, ...extra };
      if (body !== undefined && !Buffer.isBuffer(body)) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(body);
      }
      const r = await fetch(base + path, { method, headers, body });
      const raw = await r.text();
      if (!r.ok) {
        console.error("Supabase", r.status, path.split("?")[0]);
        fail(
          "Database menolak operasi. Periksa data dan konfigurasi.",
          r.status === 409 ? 409 : 502,
        );
      }
      return raw ? JSON.parse(raw) : null;
    }
    const rest = (path, method, body) =>
      request("/rest/v1/" + path, method, body, {
        Prefer: "return=representation",
      });
    if (event.httpMethod === "GET") {
      const [categories, products, settings] = await Promise.all([
        rest("categories?select=id,name&order=created_at.asc,id.asc"),
        rest(
          "products?select=id,category_id,name,original_price,discount_amount,regular_price_only,image_url&order=created_at.asc,id.asc&limit=1000",
        ),
        rest("promo_settings?id=eq.1&select=*"),
      ]);
      return response(200, { categories, products, promo: settings[0] });
    }
    if (event.httpMethod !== "POST")
      return response(405, { error: "Method not allowed" });
    if (!event.body || event.body.length > 2200000)
      fail("Permintaan terlalu besar", 413);
    const b = JSON.parse(event.body);
    if (
      typeof b.password !== "string" ||
      b.password.length > 512 ||
      !equal(b.password, password)
    )
      return response(401, { error: "Kata sandi salah." });
    if (b.action === "unlock") return response(200, { ok: true });
    if (b.action === "addCategory")
      return response(200, {
        row: (await rest("categories", "POST", { name: txt(b.name, 100) }))[0],
      });
    if (b.action === "renameCategory")
      return response(200, {
        row: (
          await rest("categories?id=eq." + uuid(b.id), "PATCH", {
            name: txt(b.name, 100),
          })
        )[0],
      });
    if (b.action === "promo") {
      const p = b.promo;
      if (
        !p ||
        typeof p.discount !== "number" ||
        !Number.isFinite(p.discount) ||
        p.discount < 0 ||
        p.discount > 100 ||
        !/^\d{4}-\d{2}-\d{2}$/.test(p.start) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(p.end) ||
        p.end < p.start
      )
        fail("Promo tidak valid");
      await rest("promo_settings?id=eq.1", "PATCH", {
        title: txt(p.title, 40),
        discount_percent: p.discount,
        start_date: p.start,
        end_date: p.end,
        theme: txt(p.theme, 65, true),
        store_name: txt(b.brand, 150),
      });
      return response(200, { ok: true });
    }
    if (b.action === "deleteProduct") {
      await rest("products?id=eq." + uuid(b.id), "DELETE");
      return response(200, { ok: true });
    }
    if (b.action === "addProduct" || b.action === "editProduct") {
      const p = b.product || {},
        patch = {};
      if ("catId" in p) patch.category_id = uuid(p.catId);
      if ("name" in p) patch.name = txt(p.name, 180);
      if ("price" in p) patch.original_price = money(p.price);
      if ("cutRp" in p)
        patch.discount_amount = p.cutRp === null ? null : money(p.cutRp);
      if ("regular" in p) {
        if (typeof p.regular !== "boolean") fail("Status tidak valid");
        patch.regular_price_only = p.regular;
      }
      if ("image" in p) {
        if (p.image === null) patch.image_url = null;
        else {
          const m =
            typeof p.image === "string" &&
            p.image.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
          if (!m) fail("Foto JPEG tidak valid");
          const buf = Buffer.from(m[1], "base64");
          if (buf.length > 1500000 || buf[0] !== 255 || buf[1] !== 216)
            fail("Foto tidak valid atau terlalu besar");
          const path = crypto.randomUUID() + ".jpg";
          await request(
            "/storage/v1/object/product-images/" + path,
            "POST",
            buf,
            { "Content-Type": "image/jpeg", "x-upsert": "false" },
          );
          patch.image_url =
            base + "/storage/v1/object/public/product-images/" + path;
        }
      }
      const rows = await rest(
        b.action === "addProduct" ? "products" : "products?id=eq." + uuid(b.id),
        b.action === "addProduct" ? "POST" : "PATCH",
        patch,
      );
      if (!rows?.length) fail("Barang tidak ditemukan", 404);
      return response(200, { row: rows[0] });
    }
    return response(400, { error: "Operasi tidak dikenal" });
  } catch (e) {
    if (!e.status) console.error("Megaria server error", e.name);
    return response(e.status || 500, {
      error: e.status ? e.message : "Terjadi kesalahan server.",
    });
  }
};
