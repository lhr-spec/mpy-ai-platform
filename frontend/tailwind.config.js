/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ground: '#f5f5f7',
        surface: '#ffffff',
        line: '#e5e5ea',
        ink: '#1d1d1f',
        muted: '#636366',
        primary: '#0071e3',
        confirmed: '#248a3d',
        draft: '#b25000',
        danger: '#d70015',
      },
      boxShadow: {
        apple: '0 1px 2px rgba(0, 0, 0, 0.04), 0 6px 20px -6px rgba(0, 0, 0, 0.06)',
        'apple-lg': '0 2px 6px rgba(0, 0, 0, 0.04), 0 18px 44px -12px rgba(0, 0, 0, 0.12)',
        pill: '0 1px 3px rgba(0, 0, 0, 0.09), 0 0.5px 1px rgba(0, 0, 0, 0.05)',
      },
      fontFamily: {
        sans: [
          '-apple-system',
          'BlinkMacSystemFont',
          '"SF Pro Display"',
          '"SF Pro Text"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Helvetica Neue"',
          'system-ui',
          'sans-serif',
        ],
        mono: [
          '"SF Mono"',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          'monospace',
        ],
      },
    },
  },
  plugins: [],
};
