/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The Dock bookings app is one static page (public/dock/app.html). /checkin is the drivers' phone page.
  async rewrites() {
    return [
      { source: '/dock', destination: '/dock/app.html' },
      { source: '/checkin', destination: '/dock/app.html' },
      // The check-in office tablet: the same page, bigger, and it forgets each driver when they're done.
      { source: '/checkin/tablet', destination: '/dock/app.html' },
      // Driver portal: /portal is the office (bookings, timeline, drivers & trucks); /driver is the drivers' phone app.
      { source: '/portal', destination: '/portal/app.html' },
      { source: '/driver', destination: '/portal/app.html' },
    ];
  },
  async headers() {
    return [
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: '/dock/:file*', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: '/portal/:file*', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
    ];
  },
};
export default nextConfig;
