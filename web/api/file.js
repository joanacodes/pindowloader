// Vercel function: GET /api/file?path=library/...
import * as blob from "@vercel/blob";
import { handleFile } from "../lib/handlers.js";

export function GET(request) {
  return handleFile(request, process.env, blob);
}
