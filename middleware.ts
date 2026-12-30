import { updateSession } from "@/lib/supabase/middleware"
import type { NextRequest } from "next/server"

export async function middleware(request: NextRequest) {
  return await updateSession(request)
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - images - .svg, .png, .jpg, .jpeg, .gif, .webp
     * - api/telegram/webhook
     * - api/whatsapp/webhook
     * - api/health
     * Feel free to modify this pattern to include more paths.
     */
    "/((?!_next/static|_next/image|favicon.ico|api/telegram/webhook|api/whatsapp/webhook|api/health|api/bot|.*.(?:svg|png|jpg|jpeg|gif|webp|mp4|webm|mov|mp3|m4a)$).*)",
  ],
}
