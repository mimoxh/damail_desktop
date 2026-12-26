/** 搜索只改变可见范围，逐项勾选和批量操作都只改动指定的模型。 */
export function updatePickedModels(picked: string[], targets: string[], checked: boolean) {
  const next = new Set(picked);
  for (const model of targets) {
    if (checked) next.add(model);
    else next.delete(model);
  }
  return [...next];
}

export type ModelFields = {
  channelId: string;
  model: string;
  // 渠道为空时跟随默认渠道，模型也为空时跟随默认模型。
  assistantChannelId: string;
  assistantModel?: string;
  translateChannelId: string;
  translateModel?: string;
};

type Channel = { id: string; provider: string; models: string[] };
type Selection = ModelFields & { channels: Channel[] };

const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

export function channelModels(ch?: Channel) {
  return ch?.models.length ? ch.models : ch?.provider === 'anthropic' ? CLAUDE_MODELS : [];
}

/** 仅在切换或编辑渠道的当下校正选择。旧列表之外的名称视为手填。 */
export function reconcileModels(previous: Selection, next: Selection) {
  const find = (id: string) => next.channels.find((ch) => ch.id === id);
  const main = find(next.channelId);

  function choose(model: string | undefined, oldId: string, channel: Channel | undefined, follow = false) {
    if (!channel) return '';
    const oldChannel = previous.channels.find((ch) => ch.id === oldId);
    const previousTarget = previous.channels.find((ch) => ch.id === channel.id);
    const cleared = !!previousTarget?.models.length && !channel.models.length;
    // 刚清空列表时，即使原模型与内置候选同名也要清除。
    const available = cleared ? [] : channelModels(channel);
    const name = model?.trim();
    if (name && (available.includes(name) || !channelModels(oldChannel).includes(name))) return name;

    if (follow) return '';
    // 内置候选只在首次使用该渠道或切换服务商时自动填入，避免后续编辑又填回预设。
    const switched = oldId !== channel.id || previousTarget?.provider !== channel.provider;
    return (switched ? channelModels(channel) : channel.models)[0] ?? '';
  }

  function secondary(id: string, model: string | undefined, oldId: string) {
    const pinned = find(id);
    const channel = pinned ?? main;
    // 固定在原默认渠道且模型留空时，换默认渠道后仍保留原来实际使用的模型。
    const wasDefault = pinned && pinned.id === oldId && oldId === previous.channelId && pinned !== main;
    const value = model || (wasDefault ? previous.model : '');
    return { id: pinned?.id ?? '', model: choose(value, oldId || previous.channelId, channel, channel === main) };
  }

  const assistant = secondary(next.assistantChannelId, next.assistantModel, previous.assistantChannelId);
  const translate = secondary(next.translateChannelId, next.translateModel, previous.translateChannelId);
  // 首次添加渠道时，表单里预填的内置默认模型不算手填值。
  const prefilled = !previous.channels.length && previous.model === CLAUDE_MODELS[0] && next.model === previous.model;
  return {
    channelId: main?.id ?? '',
    model: choose(prefilled ? '' : next.model, previous.channelId, main),
    assistantChannelId: assistant.id,
    assistantModel: assistant.model,
    translateChannelId: translate.id,
    translateModel: translate.model,
  };
}
