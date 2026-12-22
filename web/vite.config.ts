import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Relative base, so the build can be hosted under any path.
export default defineConfig({ base: './', plugins: [react()], build: { target: 'es2022', chunkSizeWarningLimit: 900 } });
