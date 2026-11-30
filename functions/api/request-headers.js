// GET /api/request-headers  The headers this browser sent (minus Cloudflare's own),
// for the "My Browser Headers" tab. Replaces third-party echo services, so a
// visitor's headers no longer go anywhere but this site.
import { echoHeaders } from '../../tools-api/headers.js';

export function onRequestGet({ request }) {
  return new Response(JSON.stringify({ headers: echoHeaders(request) }), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}
