import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';
import {
  isForbiddenSupabaseSecretKey,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from './src/utils/supabaseEnv.ts';

export default defineConfig(({mode}) => {
  const fileEnv = loadEnv(mode, process.cwd(), '');
  const resolvedSupabase = resolveSupabasePublicEnv(
    fileEnv,
    process.env as Record<string, unknown>
  );

  const validatedSupabase = validateSupabaseConfig(
    resolvedSupabase.supabaseUrl,
    resolvedSupabase.supabaseAnonKey
  );
  if (
    resolvedSupabase.supabaseAnonKey &&
    isForbiddenSupabaseSecretKey(resolvedSupabase.supabaseAnonKey)
  ) {
    throw new Error(
      `[SECURITY BUILD GUARD] ${validatedSupabase.reason || 'Phát hiện Supabase Secret Key (sb_secret_ hoặc JWT service_role) trong biến môi trường frontend! Đã dừng build để chống rò rỉ khóa bí mật.'}`
    );
  }

  return {
    define: {
      __APP_SUPABASE_URL__: JSON.stringify(
        validatedSupabase.valid ? validatedSupabase.url : resolvedSupabase.supabaseUrl
      ),
      __APP_SUPABASE_ANON_KEY__: JSON.stringify(
        validatedSupabase.valid ? validatedSupabase.anonKey : ''
      ),
    },
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const rootDir = import.meta.dirname;
          const distDir = path.resolve(rootDir, 'dist');
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }

          // Copy single-threaded @ffmpeg/core WASM assets so Vercel static builds serve `/ffmpeg-core/*` same-origin
          const ffmpegCoreSrcDir = path.resolve(rootDir, 'node_modules/@ffmpeg/core/dist/esm');
          const ffmpegCoreDistDir = path.resolve(distDir, 'ffmpeg-core');
          if (fs.existsSync(distDir) && fs.existsSync(ffmpegCoreSrcDir)) {
            fs.mkdirSync(ffmpegCoreDistDir, {recursive: true});
            for (const fileName of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
              const srcFile = path.join(ffmpegCoreSrcDir, fileName);
              const dstFile = path.join(ffmpegCoreDistDir, fileName);
              if (fs.existsSync(srcFile)) {
                fs.copyFileSync(srcFile, dstFile);
              }
            }
          }
        },
      },
    ],
    build: {
      chunkSizeWarningLimit: 700,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
                priority: 30,
              },
              {
                name: 'vendor-genai',
                test: /node_modules[\\/]@google[\\/]genai[\\/]/,
                priority: 28,
              },
              {
                name: 'vendor-supabase',
                test: /node_modules[\\/]@supabase[\\/]/,
                priority: 25,
              },
              {
                name: 'vendor-ffmpeg',
                test: /node_modules[\\/]@ffmpeg[\\/]/,
                priority: 20,
              },
              {
                name: 'vendor-icons',
                test: /node_modules[\\/]lucide-react[\\/]/,
                priority: 15,
              },
              {
                name: 'studio-admin',
                test: /src[\\/](components[\\/](AdminDashboardModal|AdminVietQrTab|AdminUserDetailDrawer|AdminReplicateUsageTab)|services[\\/](adminUserDetailsService|replicateAdminService|adminTrialPoolService))/,
                priority: 12,
                includeDependenciesRecursively: false,
              },
              {
                name: 'studio-services',
                test: /src[\\/]services[\\/](studioApi|clientGeminiEngine|commercialService|authService|accountSyncService|supabaseClient|groqSttClient)/,
                priority: 11,
                includeDependenciesRecursively: false,
              },
              {
                name: 'studio-audio',
                test: /src[\\/]audio[\\/]/,
                priority: 10,
                includeDependenciesRecursively: false,
              },
            ],
          },
        },
      },
    },
    optimizeDeps: {
      exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
