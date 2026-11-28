'use client';

import { usePathname } from 'next/navigation';

/**
 * The page's Content-Security-Policy (see lib/build.ts). Rendered into each
 * page's HTML at build time — /admin gets the admin variant (it may download
 * the inbox's sorting model), every other page the site policy.
 */
export default function CspMeta({ site, admin }: { site: string; admin: string }) {
  const path = usePathname() ?? '';
  const isAdmin = path === '/admin' || path.startsWith('/admin/');
  return <meta httpEquiv="Content-Security-Policy" content={isAdmin ? admin : site} />;
}
