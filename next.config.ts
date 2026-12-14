import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async redirects() {
    return [
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'www.callnik.com' }],
        destination: 'https://callnik.com/:path*',
        permanent: true,
      },
      // Google picked up the text "/חודש" (from "₪99 /חודש") as a URL and reports 404
      { source: '/חודש', destination: '/pricing', permanent: true },
      { source: '/%D7%97%D7%95%D7%93%D7%A9', destination: '/pricing', permanent: true },
    ]
  },
  async rewrites() {
    return [
      {
        source: '/favicon.ico',
        destination: '/icon.svg',
      },
    ]
  },
};

export default nextConfig;
