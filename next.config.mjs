/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The Gmail inbox reader (IMAP) and sender (SMTP) run as plain Node packages, not bundled.
  serverExternalPackages: ['imapflow', 'mailparser', 'nodemailer', '@napi-rs/canvas'],
  // Emailed PDFs are drawn on the server with the dock app's own code (lib/papers.ts).
  outputFileTracingIncludes: { '/api/**': ['./public/dock/app.html', './public/dock/asahi-logo.png', './lib/fonts/*'] },
  // The Dock bookings app is one static page (public/dock/app.html). /checkin is the drivers' phone page.
  async rewrites() {
    return [
      { source: '/dock', destination: '/dock/app.html' },
      { source: '/checkin', destination: '/dock/app.html' },
      // The check-in office tablet: the same page, bigger, and it forgets each driver when they're done.
      { source: '/checkin/tablet', destination: '/dock/app.html' },
      // Carriers' booking request page, opened from a link made in Settings (no sign in; the code in the link is the key).
      { source: '/book/:code', destination: '/book/app.html' },
      // Today's bookings on a wall TV: view only, connected with a code from Settings.
      { source: '/tv', destination: '/tv/app.html' },
      // Driver portal: /portal is the office (bookings, timeline, drivers & trucks); /driver is the drivers' phone app.
      { source: '/portal', destination: '/portal/app.html' },
      { source: '/driver', destination: '/portal/app.html' },
    ];
  },
  async headers() {
    return [
      // Basic browser protections on every page: no framing by other sites (stops click-jacking),
      // no guessing file types, HTTPS only, and links to other sites don't carry the page address.
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000' },
        ],
      },
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: '/dock/:file*', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      // The code is in the address: keep it out of search engines and out of the address sent to other sites.
      {
        source: '/book/:code*',
        headers: [
          { key: 'Cache-Control', value: 'no-cache' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
        ],
      },
      { source: '/tv/:file*', headers: [{ key: 'Cache-Control', value: 'no-cache' }, { key: 'X-Robots-Tag', value: 'noindex, nofollow' }] },
      { source: '/portal/:file*', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
    ];
  },
};
export default nextConfig;
