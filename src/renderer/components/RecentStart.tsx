import { CaretRight, Database, FilmStrip, FolderOpen, Headphones, Waveform } from "@phosphor-icons/react";
import { LibraryPlaceholder } from "./LibraryPlaceholder";
import libraryArt from "../assets/kuma-cloud-library.webp";
import "./recent-start.css";

export type SetupService = "kikoeru" | "voice-comic" | "nas";

interface RecentStartProps {
  pending: boolean;
  error?: string | null;
  onRetry?: () => void;
  hasLocal: boolean;
  mobile?: boolean;
  showKikoeru?: boolean;
  hasKikoeru: boolean;
  hasComics: boolean;
  connecting: boolean;
  onLocal?: () => void;
  onOpenComics?: () => void;
  localComicsBusy?: boolean;
  onOnline: () => void;
  onService: (service: SetupService) => void;
}

export function RecentStart({ pending, error, onRetry, hasLocal, mobile, showKikoeru = true, hasKikoeru, hasComics,
  connecting, onLocal, onOpenComics, localComicsBusy, onOnline, onService }: RecentStartProps) {
  if (pending && mobile) return <LibraryPlaceholder label="正在读取播放记录…" />;
  if (pending) return <div className="recent-start" role="status">正在读取播放记录…</div>;
  if (error) return <section className="recent-start" aria-label="最近播放读取失败">
    <h2>读取最近播放失败</h2>
    <p role="alert">{error}</p>
    <div className="recent-start-actions">
      <button type="button" onClick={onRetry}>重新读取</button>
    </div>
  </section>;
  const services = [
    { id: "kikoeru", icon: Headphones, label: "Kikoeru", visible: showKikoeru,
      action: hasKikoeru ? "打开 Kikoeru" : "连接 Kikoeru", hint: hasKikoeru ? "浏览自建音声库" : "连接自己的音声资料库" },
    { id: "voice-comic", icon: FilmStrip, label: "远程音声漫画", visible: !onOpenComics && window.dlsitePlayer?.supportsVoiceComics,
      action: hasComics ? "打开远程音声漫画" : "连接远程音声漫画", hint: hasComics ? "浏览作品和视频版本" : "填写服务地址和密钥" },
    { id: "nas", icon: Database, label: "NAS 下载", visible: window.dlsitePlayer?.supportsNasDownload,
      action: "设置 NAS 下载", hint: "将 ASMR.ONE 作品保存到自建音声库" },
  ] as const;

  return <section className="recent-start" aria-label="快速开始">
    <img src={libraryArt} alt="" />
    <h2>从哪里开始听？</h2>
    <p>播放过的作品会出现在这里，下次可以接着听。</p>
    <div className={onOpenComics ? "recent-start-actions with-comics" : "recent-start-actions"}>
      {onLocal && <button type="button" onClick={onLocal}>
        <FolderOpen size={20} aria-hidden="true" />
        {hasLocal ? (mobile ? "浏览本机文件" : "浏览本地文件夹") : (mobile ? "导入文件" : "添加文件夹")}
      </button>}
      <button type="button" onClick={onOnline} disabled={connecting}>
        <Waveform size={20} aria-hidden="true" />{connecting ? "正在连接…" : "浏览 ASMR.ONE"}
      </button>
      {onOpenComics && <button type="button" onClick={onOpenComics} disabled={localComicsBusy} aria-label="打开音声漫画">
        <FilmStrip size={20} aria-hidden="true" />音声漫画
      </button>}
    </div>
    {services.some(item => item.visible) && <div className="recent-start-services">
      <h3>自建服务</h3>
      {services.map(({ id, icon: Icon, visible, label, action, hint }) => visible && (
        <button type="button" key={id} aria-label={action} onClick={() => onService(id)}>
          <Icon size={22} weight="duotone" aria-hidden="true" />
          <span><strong>{label}</strong><small>{hint}</small></span>
          <CaretRight size={16} aria-hidden="true" />
        </button>
      ))}
    </div>}
  </section>;
}
