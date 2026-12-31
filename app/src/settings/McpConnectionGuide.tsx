import { type ReactNode, useId, useState } from 'react';
import { Button } from '../ui/Button';
import { TextArea, TextInput } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './identity-management.css';
import type { McpClientPreset } from './mcp-client-presets';
import { mcpEndpointUrl } from './mcp-endpoint';

/** A value to paste elsewhere, shown in full and copied with a reported result. */
export function CopyValue({ label, value }: { label: string; value: string }) {
  const id = useId();
  const [copied, setCopied] = useState('');
  const multiline = value.includes('\n');
  return (
    <div className={styles.copyValue}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      {multiline ? (
        <TextArea id={id} readOnly rows={value.split('\n').length} value={value} />
      ) : (
        <TextInput id={id} readOnly value={value} />
      )}
      <Button
        tone="quiet"
        type="button"
        aria-label={`${label}をコピー`}
        onClick={() => {
          navigator.clipboard.writeText(value).then(
            () => setCopied('コピーしました。'),
            () => setCopied('コピーできませんでした。内容を選択してコピーしてください。'),
          );
        }}
      >
        コピー
      </Button>
      <span className={styles.meta} role="status">
        {copied}
      </span>
    </div>
  );
}

/** `null` while the publication probe is running. */
export function McpPublicationStatus({ published }: { published: boolean | null }) {
  return (
    <p className={styles.hint} role="status">
      {published === null && '外部公開: 確認中です。'}
      {published === true && '外部公開: 確認済みです。'}
      {published === false && '外部公開: 未確認です。公開されるまで外部AIは接続できません。'}
    </p>
  );
}

/** How to add this installation on the client's side. Saving a permission is not a connection. */
export function McpConnectionGuide({
  client,
  published,
  publicationHelp,
  helpLink,
}: {
  client: McpClientPreset;
  published: boolean | null;
  publicationHelp: string;
  helpLink?: ReactNode;
}) {
  const endpoint = mcpEndpointUrl(window.location.origin);
  return (
    <>
      <CopyValue label="接続先URL" value={endpoint} />
      <McpPublicationStatus published={published} />
      {published === false && <StatusMessage tone="error">{publicationHelp}</StatusMessage>}
      <p className={styles.hint}>接続先URLは、登録に使うクライアントの識別URLとは別です。外部AIには接続先URLを設定します。</p>
      <ol>
        {client.steps.map(step => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {client.snippet ? <CopyValue label={client.snippet.label} value={client.snippet.value(endpoint)} /> : null}
      {Boolean(helpLink) && <p className={styles.hint}>{helpLink}</p>}
      {client.help ? (
        <p className={styles.hint}>
          <a href={client.help.url} target="_blank" rel="noreferrer">
            {client.help.label}
          </a>
        </p>
      ) : null}
    </>
  );
}
