// Vercel function: GET /api/image?u=<Pinterest file address>
import { handleImage } from "../lib/handlers.js";

export function GET(request) {
  return handleImage(request, process.env);
}
