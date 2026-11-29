import { useRef, useState } from 'react';
import { errorMessage, formatWait, isApiError } from '@/api/client';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Feedback';
import { canShareFile, downloadFile, openDownloaded } from '@/lib/download';
import { platform, type DownloadButtonProps } from '@/lib/platform';

/**
 * Mensaje de un fallo de descarga. Los 429 (informe en curso, cola llena, presupuesto horario agotado) y
 * REPORT_TOO_LARGE se muestran tal cual los redacta el servidor, que ya explica el motivo.
 */
export function downloadErrorMessage(err: unknown): string {
  if (isApiError(err) && (err.status === 429 || err.code === 'REPORT_TOO_LARGE')) return err.message;
  return errorMessage(err);
}

/** Botón de descarga con estado de carga y errores legibles (p. ej. "inténtalo en 2 minutos"). */
export function DownloadButton(props: DownloadButtonProps) {
  const Override = platform.DownloadButton;
  return Override ? <Override {...props} /> : <FetchDownloadButton {...props} />;
}

function FetchDownloadButton({
  url,
  fallbackName,
  children,
  icon = 'download',
  variant = 'secondary',
  disabled,
  className,
  busyLabel,
}: DownloadButtonProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; wait: number | null } | null>(null);
  const [done, setDone] = useState<{ name: string; blob: Blob } | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const running = useRef(false);
  return (
    <div className={className}>
      <Button
        variant={variant}
        size="lg"
        block
        icon={icon}
        loading={busy}
        disabled={disabled}
        onClick={async () => {
          if (running.current) return;
          running.current = true;
          setBusy(true);
          setError(null);
          setDone(null);
          setOpenFailed(false);
          try {
            setDone(await downloadFile(url, fallbackName));
          } catch (err) {
            setError({ message: downloadErrorMessage(err), wait: isApiError(err) && err.status === 429 ? err.retryAfter : null });
          } finally {
            running.current = false;
            setBusy(false);
          }
        }}
      >
        {busy && busyLabel ? busyLabel : children}
      </Button>
      {busy && busyLabel ? (
        <div className="mt-2" data-testid="download-progress">
          <div role="progressbar" aria-label={busyLabel} className="indeterminate-bar h-2 overflow-hidden rounded-full bg-surface-3" />
          <p role="status" className="mt-1.5 text-sm text-ink-muted">
            {busyLabel} Si hay otros informes en marcha, puede tardar hasta medio minuto. No cierres esta página.
          </p>
        </div>
      ) : null}
      {done ? <DownloadedNotice file={done} openFailed={openFailed} onOpen={() => setOpenFailed(!openDownloaded(done.blob))} onClose={() => setDone(null)} /> : null}
      {error ? (
        <Callout tone="bad" className="mt-2" live="assertive">
          {error.message}
          {error.wait ? <span className="mt-1 block text-sm text-ink-muted">Podrás volver a intentarlo en {formatWait(error.wait)}.</span> : null}
        </Callout>
      ) : null}
    </div>
  );
}

/**
 * 2D.4: confirmación visible tras descargar (en el móvil la descarga no se nota): «Informe descargado», con el
 * nombre del fichero, «Abrir» y, si el navegador lo permite, «Compartir».
 */
function DownloadedNotice({ file, openFailed, onOpen, onClose }: { file: { name: string; blob: Blob }; openFailed: boolean; onOpen: () => void; onClose: () => void }) {
  const isPdf = /\.pdf$/i.test(file.name);
  const asFile = new File([file.blob], file.name, { type: file.blob.type || (isPdf ? 'application/pdf' : 'application/octet-stream') });
  const canShare = canShareFile(asFile);
  return (
    <div data-testid="download-done">
    <Callout tone="ok" icon="check" className="mt-2" live="polite" title={isPdf ? 'Informe descargado' : 'Archivo descargado'}>
      <span className="block break-all text-sm">{file.name}</span>
      <span className="mt-2 flex flex-wrap gap-2">
        <Button variant="secondary" size="md" icon="external" onClick={onOpen}>
          Abrir
        </Button>
        {canShare ? (
          <Button
            variant="secondary"
            size="md"
            icon="upload"
            onClick={() => {
              void navigator.share({ files: [asFile], title: file.name }).catch(() => undefined);
            }}
          >
            Compartir
          </Button>
        ) : null}
        <Button variant="ghost" size="md" onClick={onClose}>
          Cerrar
        </Button>
      </span>
      {openFailed ? <span className="mt-2 block text-sm">Tu navegador ha bloqueado la apertura. Busca el archivo en la carpeta de descargas.</span> : null}
    </Callout>
    </div>
  );
}
