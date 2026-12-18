window.__ModuleLoader__.load({
  id: 'dsh-web-firecrawl',
  factory: (require) => {
    const { createElement: h, useEffect, useId, useState } = require('react');
    const { Button, SettingsSecretField } = require('@deepseek-ai/dsh-client-ui-primitives');
    const namespace = 'webFirecrawl';
    const formStyle = { display: 'grid', gap: '8px' };
    const actionsStyle = { display: 'flex', flexWrap: 'wrap', gap: '8px' };

    const en = {
      firecrawl: 'Firecrawl API key',
      firecrawlHint: 'Used for web search and page fetching.',
      deepseek: 'DeepSeek API key',
      deepseekHint: 'Used for fallback. Harness also shares this key with models configured to use DEEPSEEK_API_KEY.',
      loading: 'Checking credential status…',
      configured: 'Configured',
      unconfigured: 'Not configured',
      readonly: 'This credential is read-only.',
      save: 'Save key',
      remove: 'Remove stored key',
      saved: 'Key saved.',
      removed: 'Stored key removed.',
      loadFailed: 'Could not read credential status.',
      saveFailed: 'Could not save the key.',
      removeFailed: 'Could not remove the stored key.',
    };
    const zh = {
      firecrawl: 'Firecrawl API Key',
      firecrawlHint: '用于网页搜索和抓取。',
      deepseek: 'DeepSeek API Key',
      deepseekHint: '用于回退。若有模型配置为使用 DEEPSEEK_API_KEY，它们也会共用此密钥。',
      loading: '正在读取密钥状态…',
      configured: '已配置',
      unconfigured: '未配置',
      readonly: '此密钥为只读。',
      save: '保存密钥',
      remove: '移除已存密钥',
      saved: '密钥已保存。',
      removed: '已移除保存的密钥。',
      loadFailed: '无法读取密钥状态。',
      saveFailed: '无法保存密钥。',
      removeFailed: '无法移除保存的密钥。',
    };

    async function describeCredential(credentials, reference) {
      const result = await credentials.describe([reference]);
      if (!result.ok || !result.value[reference]) throw new Error('Credential status unavailable');
      return result.value[reference];
    }

    function CredentialField({ credentials, reference, label, hint, t }) {
      const id = useId();
      const [info, setInfo] = useState(null);
      const [text, setText] = useState('');
      const [busy, setBusy] = useState(false);
      const [feedback, setFeedback] = useState(null);

      async function load() {
        try {
          setInfo(await describeCredential(credentials, reference));
        } catch {
          setInfo(null);
          setFeedback('loadFailed');
        }
      }

      useEffect(() => {
        void load();
      }, [credentials, reference]);

      async function update(remove = false) {
        const key = text.trim();
        if (busy || !info?.writable || (!remove && !key)) return;
        setBusy(true);
        setFeedback(null);
        try {
          const result = remove ? await credentials.unset(reference) : await credentials.set(reference, key);
          if (!result.ok) throw new Error('Credential write rejected');
          setText('');
          setFeedback(remove ? 'removed' : 'saved');
          await load();
        } catch {
          setFeedback(remove ? 'removeFailed' : 'saveFailed');
        } finally {
          setBusy(false);
        }
      }

      const disabled = busy || !info?.writable;
      const stateLabel = info ? t(info.configured ? 'configured' : 'unconfigured') : undefined;
      const state = feedback ?? (!info ? 'loading' : info.writable ? null : 'readonly');
      return h('form',
        {
          style: formStyle,
          'aria-label': label,
          onSubmit: (event) => {
            event.preventDefault();
            void update();
          },
        },
        h(SettingsSecretField, {
          id, label, hint, disabled, text, stateLabel,
          configured: info?.configured === true,
          onEdit: (value) => {
            setText(value);
            setFeedback(null);
          },
        }),
        h('div', { style: actionsStyle },
          h(Button, { size: 'sm', type: 'submit', disabled: disabled || !text.trim() }, t('save')),
          info?.source === 'file' && h(Button, {
            size: 'sm', variant: 'outline', type: 'button', disabled,
            onClick: () => void update(true),
          }, t('remove')),
        ),
        h('div', { role: 'status' }, state && t(state)),
      );
    }

    function CredentialSettings({ credentials, t }) {
      return h('div', { style: { display: 'grid', gap: '20px' } },
        h(CredentialField, {
          credentials, reference: 'FIRECRAWL_API_KEY', label: t('firecrawl'), hint: t('firecrawlHint'), t,
        }),
        h(CredentialField, {
          credentials, reference: 'DEEPSEEK_API_KEY', label: t('deepseek'), hint: t('deepseekHint'), t,
        }),
      );
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.credentials'],
      apply(ctx) {
        const credentials = ctx.remote.credentials;
        ctx.effect(() => ctx.locale.register(namespace, { en, zh }));
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-web-firecrawl',
          locale: namespace,
          inject: () => ({ credentials }),
        }, CredentialSettings));
      },
    };
  },
});
