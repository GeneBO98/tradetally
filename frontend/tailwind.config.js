import containerQueries from '@tailwindcss/container-queries'

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{vue,js,ts,jsx,tsx}",
  ],
  darkMode: 'class',
  theme: {
    extend: {
      fontFamily: {
        sans: ['"IBM Plex Sans"', 'ui-sans-serif', 'system-ui', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'sans-serif'],
        mono: ['"IBM Plex Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace'],
      },
      colors: {
        primary: {
          50: '#fef5ea',
          100: '#fde7ca',
          200: '#fcd098',
          300: '#fab05b',
          400: '#f78f2f',
          500: '#F0812A',
          600: '#e46a16',
          700: '#bd4f13',
          800: '#973f17',
          900: '#7a3616',
          950: '#431c0b',
        },
        success: '#15803d', // green-700, the win green used in text and charts
        danger: '#dc2626',  // red-600
        warning: '#ca8a04', // yellow-600
      }
    },
  },
  plugins: [
    containerQueries,
  ],
}
