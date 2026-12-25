/**
 * 设置弹窗：外观 / 历史记录 / 关于
 * 打开时快照当前设置；点「取消」或遮罩/× 回滚，点「保存」确认保留。
 */
import { useEffect, useState } from 'react';
import { X, Palette, History, Info, Check } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import { ModalShell } from '@/components/ModalShell';
import {
  useSettings,
  type AppSettings,
  type ThemeMode,
  type ScaleOption,
  SCALE_FACTOR,
  SQL_FONT_SIZE,
} from '@/stores/settings';
import logo from '../../assets/logo.png';

interface Props {
  open: boolean;
  onClose: () => void;
}

type Tab = 'appearance' | 'history' | 'about';

export function SettingsDialog({ open, onClose }: Props) {
  const [tab, setTab] = useState<Tab>('appearance');
  const [snapshot, setSnapshot] = useState<AppSettings | null>(null);

  // 打开时快照，供取消回滚
  useEffect(() => {
    if (open) setSnapshot(useSettings.getState().settings);
  }, [open]);

  const handleCancel = () => {
    const snap = useSettings.getState().settings;
    if (snapshot && snapshot !== snap) useSettings.getState().set(snapshot);
    onClose();
  };

  return (
    <ModalShell
      open={open}
      onClose={handleCancel}
      panelClass="flex h-[520px] w-[720px] flex-col"
    >
        {/* 头部 */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
          <h2 className="text-sm font-semibold text-fg">设置</h2>
          <button className="rounded p-1 text-fg-subtle hover:bg-surface-2" onClick={handleCancel}>
            <X size={15} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* 侧边导航 */}
          <div className="w-36 shrink-0 border-r border-border py-2">
            {(
              [
                ['appearance', '外观', <Palette size={14} key="i" />],
                ['history', '历史记录', <History size={14} key="i" />],
                ['about', '关于', <Info size={14} key="i" />],
              ] as [Tab, string, React.ReactNode][]
            ).map(([key, label, icon]) => (
              <button
                key={key}
                className={cn(
                  'flex w-full items-center gap-2 px-4 py-2 text-xs',
                  tab === key
                    ? 'bg-accent/10 text-accent'
                    : 'text-fg-muted hover:bg-surface-2'
                )}
                onClick={() => setTab(key)}
              >
                {icon}
                {label}
              </button>
            ))}
          </div>

          {/* 内容区 */}
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {tab === 'appearance' && <AppearanceSection />}
            {tab === 'history' && <HistorySection />}
            {tab === 'about' && <AboutSection />}
          </div>
        </div>

        {/* 底部：保存 / 取消 */}
        <div className="flex h-12 shrink-0 items-center justify-end gap-2 border-t border-border px-4">
          <Button variant="outline" size="md" onClick={handleCancel}>
            取消
          </Button>
          <Button size="md" onClick={onClose}>
            保存
          </Button>
        </div>
    </ModalShell>
  );
}

/* ---------------- 外观 ---------------- */

function AppearanceSection() {
  const { settings, set } = useSettings();

  return (
    <div className="space-y-6">
      <Section title="主题模式">
        <div className="flex gap-2">
          {(
            [
              ['light', '日间'],
              ['dark', '夜间'],
              ['system', '跟随系统'],
            ] as [ThemeMode, string][]
          ).map(([mode, label]) => (
            <button
              key={mode}
              className={cn(
                'rounded-md border px-3 py-1.5 text-xs transition-colors',
                settings.themeMode === mode
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-border text-fg-muted hover:bg-surface-2'
              )}
              onClick={() => set({ themeMode: mode })}
            >
              {label}
            </button>
          ))}
        </div>
      </Section>

      <Section title="UI 字号" desc="影响整个界面的文字大小，实时生效">
        <ScalePicker
          value={settings.uiScale}
          onChange={(v) => set({ uiScale: v })}
          labels={{ small: '小（默认）', medium: '中', large: '大' }}
        />
        <div className="mt-2 rounded bg-surface-2 px-3 py-2 text-xs text-fg-muted" style={{ zoom: SCALE_FACTOR[settings.uiScale] }}>
          预览：连接 · 查询 · 结果集 1234567890
        </div>
      </Section>

      <Section title="SQL 编辑器字号" desc="查询对话框内 SQL 文本的大小，实时生效">
        <ScalePicker
          value={settings.sqlFontSize}
          onChange={(v) => set({ sqlFontSize: v })}
          labels={{ small: '小（默认）', medium: '中', large: '大' }}
        />
        <div
          className="mt-2 rounded bg-surface-2 px-3 py-2 font-mono text-fg-muted"
          style={{ fontSize: SQL_FONT_SIZE[settings.sqlFontSize] }}
        >
          SELECT * FROM users WHERE id = 1;
        </div>
      </Section>

      <Section title="动效" desc="界面过渡动画开关；关闭后所有切换立即完成，无动画">
        <div className="flex gap-2">
          {(
            [
              [true, '开启'],
              [false, '关闭'],
            ] as [boolean, string][]
          ).map(([v, label]) => (
            <button
              key={String(v)}
              className={cn(
                'rounded-md border px-3 py-1.5 text-xs transition-colors',
                settings.animations === v
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-border text-fg-muted hover:bg-surface-2'
              )}
              onClick={() => set({ animations: v })}
            >
              {label}
            </button>
          ))}
        </div>
      </Section>
    </div>
  );
}

/* ---------------- 历史记录 ---------------- */

function HistorySection() {
  const { settings, set } = useSettings();

  return (
    <div className="space-y-6">
      <Section title="保留时间" desc="超过该天数的历史记录将被自动清理">
        <div className="flex items-center gap-2">
          <input
            type="number"
            className="input h-8 w-24 px-2 text-xs"
            min={1}
            max={3650}
            value={settings.historyDays}
            onChange={(e) => set({ historyDays: Math.max(1, Number(e.target.value) || 90) })}
          />
          <span className="text-xs text-fg-muted">天</span>
          <span className="text-2xs text-fg-subtle">（默认 90 天）</span>
        </div>
      </Section>

      <Section title="每连接最大条数" desc="超过后自动清理最早的记录">
        <div className="flex items-center gap-2">
          <input
            type="number"
            className="input h-8 w-24 px-2 text-xs"
            min={100}
            max={100000}
            step={100}
            value={settings.historyMaxPerConn}
            onChange={(e) => set({ historyMaxPerConn: Math.max(100, Number(e.target.value) || 1000) })}
          />
          <span className="text-xs text-fg-muted">条</span>
          <span className="text-2xs text-fg-subtle">（默认 1000 条）</span>
        </div>
      </Section>

      <div className="rounded border border-border bg-surface-2 px-3 py-2.5 text-2xs text-fg-subtle">
        历史记录按连接隔离——每个连接只能看到自己执行过的 SQL。查询执行后（含超时与失败）自动记录。
      </div>
    </div>
  );
}

/* ---------------- 关于 ---------------- */

function AboutSection() {
  const { settings } = useSettings();
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <img src={logo} alt="dbstudio" className="h-12 w-12 object-contain" />
        <div>
          <div className="text-sm font-semibold text-fg">dbstudio</div>
          <div className="text-xs text-fg-muted">现代化数据库管理工具</div>
        </div>
      </div>

      <div className="space-y-2 rounded border border-border bg-surface-2 px-4 py-3 text-xs">
        <Row label="版本" value="0.1.1" />
        <Row label="作者" value="涛涛" />
        <Row label="联系方式" value="1206669525@qq.com" />
        <Row label="架构" value="Electron + React + TypeScript" />
        <Row label="支持数据库" value="SQL Server 2008 R2+ / MySQL 5.7+" />
      </div>

      <div className="text-2xs text-fg-subtle">
        当前主题：{settings.themeMode === 'light' ? '日间' : settings.themeMode === 'dark' ? '夜间' : '跟随系统'} ·
        UI {settings.uiScale === 'small' ? '小' : settings.uiScale === 'medium' ? '中' : '大'} ·
        SQL {settings.sqlFontSize === 'small' ? '小' : settings.sqlFontSize === 'medium' ? '中' : '大'}
      </div>
    </div>
  );
}

/* ---------------- 小组件 ---------------- */

function Section({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-xs font-medium text-fg">{title}</div>
      {desc && <div className="mb-2 text-2xs text-fg-subtle">{desc}</div>}
      {children}
    </div>
  );
}

function ScalePicker({
  value,
  onChange,
  labels,
}: {
  value: ScaleOption;
  onChange: (v: ScaleOption) => void;
  labels: Record<ScaleOption, string>;
}) {
  return (
    <div className="flex gap-2">
      {(['small', 'medium', 'large'] as ScaleOption[]).map((s) => (
        <button
          key={s}
          className={cn(
            'flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs transition-colors',
            value === s
              ? 'border-accent bg-accent/10 text-accent'
              : 'border-border text-fg-muted hover:bg-surface-2'
          )}
          onClick={() => onChange(s)}
        >
          {value === s && <Check size={11} />}
          {labels[s]}
        </button>
      ))}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between">
      <span className="text-fg-subtle">{label}</span>
      <span className="selectable text-fg">{value}</span>
    </div>
  );
}
