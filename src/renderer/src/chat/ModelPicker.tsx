import { Menu } from '@base-ui/react/menu';
import { AudioLines, Brain, Check, ChevronDown, Eye } from 'lucide-react';
import type { InstalledModel } from '../../../shared/types';
import { Progress } from '../components/ui/controls';
import { ICON_SM } from '../components/ui/icon';
import { MenuContent, MenuItem, MenuSeparator } from '../components/ui/menu';
import { Tip } from '../components/ui/tooltip';
import { formatBytes } from '../lib/format';
import { useStore } from '../lib/store';
import { loadModel, models } from '../state/models';
import { navigate } from '../state/ui';

export function ModelPicker({
  installed,
  chosen,
  contextLength,
  onChoose,
}: {
  installed: InstalledModel[];
  chosen: InstalledModel | null;
  /** The chat's own context length, so loading ahead of the first message is the load it will use. */
  contextLength: number | null;
  onChoose: (model: InstalledModel) => void;
}) {
  const runtime = useStore(models, (state) => state.runtime);
  const loadingChosen = runtime?.status === 'loading' && runtime.modelId === chosen?.id;

  return (
    <Menu.Root>
      <Menu.Trigger
        className="no-drag flex h-7 max-w-56 items-center gap-1.5 rounded-control px-2 text-muted text-sm hover:bg-surface-2 hover:text-fg data-popup-open:bg-surface-2 data-popup-open:text-fg"
        aria-label={chosen ? `Model: ${chosen.displayName}` : 'Choose a model'}
      >
        <span className="truncate">{chosen?.displayName ?? 'Choose a model'}</span>
        {loadingChosen && <span className="shrink-0 text-faint text-xs">Loading…</span>}
        <ChevronDown {...ICON_SM} className="shrink-0" />
      </Menu.Trigger>
      <MenuContent side="top" align="end" className="w-80">
        <div className="px-2 pt-1.5 pb-1 font-medium text-faint text-xs">Chat models on this Mac</div>
        {installed.map((model) => {
          const loaded = runtime?.modelId === model.id;
          const status = loaded ? runtime?.status : null;
          return (
            <MenuItem
              key={model.id}
              onClick={() => {
                onChoose(model);
                if (!loaded || status === 'unloaded' || status === 'error') {
                  void loadModel(model.id, contextLength ?? undefined);
                }
              }}
              className="h-auto py-1.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate">{model.displayName}</span>
                  {model.vision && (
                    <Tip label="Can see images">
                      <span className="flex text-faint">
                        <Eye size={13} strokeWidth={1.75} aria-label="Vision" />
                      </span>
                    </Tip>
                  )}
                  {model.audio && (
                    <Tip label="Can hear audio">
                      <span className="flex text-faint">
                        <AudioLines size={13} strokeWidth={1.75} aria-label="Audio" />
                      </span>
                    </Tip>
                  )}
                  {model.reasoning && (
                    <Tip label="Thinks before answering">
                      <span className="flex text-faint">
                        <Brain size={13} strokeWidth={1.75} aria-label="Reasoning" />
                      </span>
                    </Tip>
                  )}
                </div>
                <div className="mt-0.5 text-faint text-xs">
                  {[model.quantization, formatBytes(model.sizeBytes)].filter(Boolean).join(' · ')}
                  {status === 'loaded' && ' · Loaded'}
                  {status === 'loading' && ' · Loading…'}
                  {status === 'error' && ' · Failed to load'}
                </div>
                {status === 'loading' && <Progress value={null} label="Loading model" className="mt-1.5 w-full" />}
              </div>
              {model.id === chosen?.id && <Check {...ICON_SM} className="text-fg" />}
            </MenuItem>
          );
        })}
        <MenuSeparator />
        <MenuItem onClick={() => navigate({ name: 'models' })}>Manage models…</MenuItem>
      </MenuContent>
    </Menu.Root>
  );
}
