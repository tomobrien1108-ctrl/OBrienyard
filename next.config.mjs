/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The Dock bookings app is one static page (public/dock/app.html). /checkin is the drivers' phone page.
  async rewrites() {
    return [
      { source: '/dock', destination: '/dock/app.html' },
      { source: '/checkin', destination: '/dock/app.html' },
    ];
  },
  async headers() {
    return [
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: '/dock/:file*', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
    ];
  },
};
export default nextConfig;
