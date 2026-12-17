import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera,
  Check,
  Loader2,
  RefreshCw,
  RotateCcw,
  SwitchCamera,
  Upload,
  X,
} from 'lucide-react';

interface CameraCaptureModalProps {
  open: boolean;
  title: string;
  onCapture: (file: File) => Promise<void> | void;
  onFallbackFilePick: () => void;
  onClose: () => void;
}

export function CameraCaptureModal({
  open,
  title,
  onCapture,
  onFallbackFilePick,
  onClose,
}: CameraCaptureModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraList, setCameraList] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceIndex, setSelectedDeviceIndex] = useState<number>(-1);
  const [starting, setStarting] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const [capturedBlob, setCapturedBlob] = useState<Blob | null>(null);
  const [capturedPreviewUrl, setCapturedPreviewUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedCount, setSavedCount] = useState(0);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const clearCapturedPreview = useCallback(() => {
    setCapturedBlob(null);
    setCapturedPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, []);

  const startCamera = useCallback(
    async (mode: 'environment' | 'user', explicitDeviceId?: string) => {
      stopStream();
      setStarting(true);
      setCameraError(null);

      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setStarting(false);
        setCameraError(
          'Trình duyệt hiện tại không hỗ trợ mở máy ảnh trực tiếp. Em có thể dùng nút bên dưới để chụp/chọn từ máy.'
        );
        return;
      }

      const tryConstraints: MediaStreamConstraints[] = explicitDeviceId
        ? [
            {
              video: {
                deviceId: { exact: explicitDeviceId },
                width: { ideal: 2560 },
                height: { ideal: 1920 },
              },
              audio: false,
            },
            { video: { deviceId: { exact: explicitDeviceId } }, audio: false },
          ]
        : [
            {
              video: {
                facingMode: { ideal: mode },
                width: { ideal: 2560 },
                height: { ideal: 1920 },
              },
              audio: false,
            },
            {
              video: { facingMode: mode },
              audio: false,
            },
            {
              video: true,
              audio: false,
            },
          ];

      let stream: MediaStream | null = null;
      let lastErr: unknown = null;

      for (const constraints of tryConstraints) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
          break;
        } catch (err) {
          lastErr = err;
          if (
            err instanceof DOMException &&
            (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')
          ) {
            break;
          }
        }
      }

      if (!stream) {
        setStarting(false);
        if (lastErr instanceof DOMException) {
          if (lastErr.name === 'NotAllowedError' || lastErr.name === 'PermissionDeniedError') {
            setCameraError(
              'Trình duyệt chưa được cấp quyền sử dụng máy ảnh. Hãy bấm cho phép truy cập Camera trên thanh địa chỉ rồi thử lại.'
            );
          } else if (lastErr.name === 'NotFoundError' || lastErr.name === 'DevicesNotFoundError') {
            setCameraError('Không tìm thấy máy ảnh (webcam) trên thiết bị này.');
          } else if (lastErr.name === 'NotReadableError' || lastErr.name === 'TrackStartError') {
            setCameraError(
              'Máy ảnh đang được ứng dụng khác sử dụng. Hãy đóng ứng dụng kia rồi thử mở lại.'
            );
          } else {
            setCameraError(`Không thể khởi động máy ảnh (${lastErr.message || lastErr.name}).`);
          }
        } else {
          setCameraError('Không thể khởi động máy ảnh trên thiết bị này.');
        }
        return;
      }

      streamRef.current = stream;

      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videos = devices.filter((d) => d.kind === 'videoinput');
        setCameraList(videos);
      } catch {
        // Device enumeration is optional
      }

      const videoEl = videoRef.current;
      if (videoEl) {
        videoEl.srcObject = stream;
        try {
          await videoEl.play();
        } catch {
          // AutoPlay will kick in once metadata loads
        }
      }
      setStarting(false);
    },
    [stopStream]
  );

  // Open & start camera when modal opens; clean up on close
  useEffect(() => {
    if (!open) {
      stopStream();
      clearCapturedPreview();
      setSavedCount(0);
      setSelectedDeviceIndex(-1);
      return;
    }

    const deviceId =
      selectedDeviceIndex >= 0 && cameraList[selectedDeviceIndex]
        ? cameraList[selectedDeviceIndex].deviceId
        : undefined;
    void startCamera(facingMode, deviceId);

    return () => {
      stopStream();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, facingMode, selectedDeviceIndex]);

  // Ensure preview URL is revoked on unmount
  useEffect(() => {
    return () => {
      if (capturedPreviewUrl) URL.revokeObjectURL(capturedPreviewUrl);
    };
  }, [capturedPreviewUrl]);

  if (!open) return null;

  const handleSwitchCamera = () => {
    clearCapturedPreview();
    if (cameraList.length > 1) {
      const nextIdx = selectedDeviceIndex < 0 ? 1 : (selectedDeviceIndex + 1) % cameraList.length;
      setSelectedDeviceIndex(nextIdx);
    } else {
      setSelectedDeviceIndex(-1);
      setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'));
    }
  };

  const handleTakeSnapshot = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      setCameraError('Máy ảnh chưa sẵn sàng, vui lòng chờ 1 giây rồi bấm chụp lại.');
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setCameraError('Không thể lưu khung hình vừa chụp. Vui lòng thử lại.');
          return;
        }
        clearCapturedPreview();
        const previewUrl = URL.createObjectURL(blob);
        setCapturedBlob(blob);
        setCapturedPreviewUrl(previewUrl);
      },
      'image/jpeg',
      0.92
    );
  };

  const handleConfirmPhoto = async (keepShooting: boolean) => {
    if (!capturedBlob) return;
    setSaving(true);
    try {
      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, '-')
        .slice(0, 19);
      const file = new File([capturedBlob], `chup_bai_${stamp}.jpg`, {
        type: 'image/jpeg',
      });
      await onCapture(file);
      setSavedCount((c) => c + 1);
      clearCapturedPreview();

      if (!keepShooting) {
        stopStream();
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleClose = () => {
    stopStream();
    clearCapturedPreview();
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/90 backdrop-blur-xs flex items-center justify-center sm:p-4"
      onClick={handleClose}
    >
      <div
        className="w-full h-[100dvh] sm:h-[85dvh] sm:max-h-[720px] sm:max-w-2xl bg-slate-950 sm:rounded-2xl overflow-hidden flex flex-col border border-slate-800 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Bar */}
        <div className="px-4 py-3 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-white truncate">Chụp ảnh bài làm</h3>
            <p className="text-xs text-slate-300 truncate">
              {title}
              {savedCount > 0 ? ` · Đã lưu ${savedCount} ảnh` : ''}
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {!capturedPreviewUrl && !cameraError && (
              <button
                type="button"
                onClick={handleSwitchCamera}
                disabled={starting}
                aria-label="Đổi máy ảnh trước hoặc sau"
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm font-bold transition-colors cursor-pointer disabled:opacity-50"
              >
                <SwitchCamera className="w-4 h-4" />
                <span className="hidden sm:inline">Đổi camera</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              aria-label="Đóng máy ảnh"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Camera Viewfinder or Captured Preview */}
        <div className="relative flex-1 min-h-0 bg-black flex items-center justify-center overflow-hidden">
          {/* Live video stays mounted so stream remains warm when retaking */}
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className={`w-full h-full object-contain ${
              capturedPreviewUrl || cameraError ? 'hidden' : 'block'
            }`}
          />

          {/* Subtle page alignment guides when live */}
          {!capturedPreviewUrl && !cameraError && !starting && (
            <div className="pointer-events-none absolute inset-4 sm:inset-6 border border-white/25 rounded-xl">
              <span className="absolute -top-px -left-px w-5 h-5 border-t-2 border-l-2 border-white/80 rounded-tl-lg" />
              <span className="absolute -top-px -right-px w-5 h-5 border-t-2 border-r-2 border-white/80 rounded-tr-lg" />
              <span className="absolute -bottom-px -left-px w-5 h-5 border-b-2 border-l-2 border-white/80 rounded-bl-lg" />
              <span className="absolute -bottom-px -right-px w-5 h-5 border-b-2 border-r-2 border-white/80 rounded-br-lg" />
            </div>
          )}

          {/* Loading overlay */}
          {starting && !cameraError && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-950/80 text-white px-6 text-center">
              <Loader2 className="w-8 h-8 animate-spin text-blue-400" />
              <p className="text-base font-bold">Đang mở máy ảnh...</p>
              <p className="text-sm text-slate-300">
                Nếu trình duyệt hỏi quyền truy cập máy ảnh, em hãy bấm &ldquo;Cho phép&rdquo;.
              </p>
            </div>
          )}

          {/* Captured Preview */}
          {capturedPreviewUrl && (
            <img
              src={capturedPreviewUrl}
              alt="Ảnh bài làm vừa chụp"
              className="w-full h-full object-contain bg-black"
            />
          )}

          {/* Error state with retry + fallback */}
          {cameraError && (
            <div className="p-6 max-w-md text-center space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center mx-auto">
                <AlertCircle className="w-6 h-6" />
              </div>
              <p className="text-base font-bold text-white leading-snug">
                Chưa mở được máy ảnh trực tiếp
              </p>
              <p className="text-sm text-slate-300 leading-relaxed">{cameraError}</p>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => void startCamera(facingMode)}
                  className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-600 text-white text-sm font-bold cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4" />
                  <span>Thử mở lại camera</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    onFallbackFilePick();
                  }}
                  className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-sm font-bold cursor-pointer"
                >
                  <Upload className="w-4 h-4" />
                  <span>Chụp / chọn từ máy</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Controls */}
        <div className="px-3 sm:px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-slate-900 border-t border-slate-800 shrink-0">
          {capturedPreviewUrl ? (
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={clearCapturedPreview}
                className="min-h-[48px] inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-sm sm:text-[15px] font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <RotateCcw className="w-4 h-4 shrink-0" />
                <span>Chụp lại</span>
              </button>

              <button
                type="button"
                disabled={saving}
                onClick={() => void handleConfirmPhoto(true)}
                className="min-h-[48px] inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl bg-slate-800 border border-slate-600 hover:bg-slate-700 text-white text-sm sm:text-[15px] font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <Camera className="w-4 h-4 shrink-0" />
                <span>Chụp tiếp</span>
              </button>

              <button
                type="button"
                disabled={saving}
                onClick={() => void handleConfirmPhoto(false)}
                className="min-h-[48px] inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-600 text-white text-sm sm:text-[15px] font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                {saving ? (
                  <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
                ) : (
                  <Check className="w-4 h-4 shrink-0" />
                )}
                <span>Dùng ảnh</span>
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs sm:text-sm text-slate-300 leading-snug max-w-[165px] sm:max-w-xs">
                Đặt trang giấy rõ nét, đủ sáng rồi bấm nút chụp.
              </p>

              <button
                type="button"
                disabled={starting || Boolean(cameraError)}
                onClick={handleTakeSnapshot}
                aria-label="Chụp ảnh"
                className="min-h-[52px] inline-flex items-center justify-center gap-2.5 px-5 py-2.5 rounded-full bg-white hover:bg-slate-100 active:scale-95 text-slate-950 text-base font-bold shadow-lg transition-all cursor-pointer disabled:opacity-40 whitespace-nowrap"
              >
                <span className="w-7 h-7 rounded-full bg-blue-700 text-white flex items-center justify-center">
                  <Camera className="w-4 h-4" />
                </span>
                <span>Chụp ngay</span>
              </button>

              <div className="min-w-[84px] sm:w-[120px] text-right shrink-0">
                {savedCount > 0 && (
                  <button
                    type="button"
                    onClick={handleClose}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-600 text-white text-sm font-bold cursor-pointer whitespace-nowrap"
                  >
                    Xong ({savedCount})
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
