// The context root the app is served under: "" at a domain root (development, Vercel), "/iocrapp" on the
// company server. Set once at build time (NEXT_PUBLIC_BASE_PATH); next.config.ts gives it to Next.js,
// which adds it to <Link>, router.push and redirect(). URLs built by hand (history API, fetch of a public
// file, CSS url()) add it here.
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
