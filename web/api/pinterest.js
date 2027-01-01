// Vercel function: POST /api/pinterest
import { handleApi } from "../lib/handlers.js";

export function POST(request) {
  return handleApi(request, process.env);
}

export function GET() {
  return Response.json({ error: "Use POST.", code: "method" }, { status: 405 });
}
