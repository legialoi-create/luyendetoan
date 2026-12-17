import { useEffect, useState } from 'react';
import { FileCheck2, ImageOff } from 'lucide-react';
import { loadLocalDriveConfig, toProxiedDriveImageUrl } from '../../lib/googleDriveStorage.ts';

interface ProtectedImageProps {
  src: string;
  token: string;
  alt: string;
  className?: string;
  onClick?: () => void;
}

/**
 * Fetches protected submission images with Authorization Bearer header
 * (or proxies Google Drive images cleanly through same-origin backend).
 */
export function ProtectedImage({ src, token, alt, className, onClick }: ProtectedImageProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!src) {
      setObjectUrl(null);
      setFailed(false);
      return;
    }
    if (src.startsWith('data:')) {
      setFailed(false);
      setObjectUrl(src);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    setFailed(false);
    setObjectUrl(null);

    const resolvedSrc = toProxiedDriveImageUrl(src, loadLocalDriveConfig().webhookUrl);
    const isDriveProxy = resolvedSrc.startsWith('/api/storage/gdrive-image');

    fetch(resolvedSrc, token && !isDriveProxy ? { headers: { Authorization: `Bearer ${token}` } } : undefined)
      .then((res) => {
        if (!res.ok) throw new Error('Image load failed');
        return res.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [src, token]);

  if (!src) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 bg-slate-50 text-slate-600 p-4 rounded-lg border border-slate-200 min-h-[110px]">
        <FileCheck2 className="w-5 h-5 text-blue-700" />
        <span className="text-xs text-center leading-relaxed">
          {alt} — Ảnh bài làm đã được lưu an toàn trên hệ thống.
        </span>
      </div>
    );
  }

  if (failed) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 bg-slate-100 text-slate-500 p-4 rounded-lg border border-slate-200 min-h-[120px]">
        <ImageOff className="w-5 h-5" />
        <span className="text-xs text-center">Không thể tải ảnh bài làm</span>
      </div>
    );
  }

  if (!objectUrl) {
    return (
      <div className="animate-pulse bg-slate-100 rounded-lg min-h-[120px] w-full border border-slate-200" />
    );
  }

  return (
    <img
      src={objectUrl}
      alt={alt}
      referrerPolicy="no-referrer"
      onClick={onClick}
      className={className}
    />
  );
}
