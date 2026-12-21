// Health check for PM2/uptime monitors and the reverse proxy: GET /healthz.
// Returns 200 when the app can reach its database, 503 otherwise.
import prisma from "../db.server";

export const loader = async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ status: "error" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
};
