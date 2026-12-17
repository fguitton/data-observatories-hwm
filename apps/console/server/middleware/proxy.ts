import { defineMiddleware, proxyRequest } from 'nitro/h3';

// Production: forward the facility API, sign-in and OAuth paths to the controller, keeping cookies same-origin.
// HWM_API is read at run time so one build serves any environment.
const PREFIXES = ['/api/', '/auth/', '/oauth/'];

export default defineMiddleware((event) => {
  const { pathname, search } = event.url;
  if (!PREFIXES.some((p) => pathname.startsWith(p))) return;
  const api = (process.env.HWM_API ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
  return proxyRequest(event, `${api}${pathname}${search}`);
});
