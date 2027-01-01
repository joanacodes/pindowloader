// Vercel function: POST /api/library
import * as blob from "@vercel/blob";
import { handleLibrary } from "../lib/library.js";

export function POST(request) {
  return handleLibrary(request, process.env, { blob });
}
