/** Attachments and blocks as slack-go reads and writes them: without the fields that it does not know. */
import { ArgoError } from '../../errors.ts';
import { isObject, own } from '../../json/index.ts';
import { decodeJson } from '../../settings/go-decode.ts';
import { type GoType, goSlice, goTypeTable, orderedJson, RawJson } from '../go-types.ts';
import { SLACK_STRUCTS } from './slack-types.ts';

type Decoder = Parameters<GoType<unknown>['read']>[2];
/** Turns one value of a union into JSON. */
type Rewrite = (value: unknown, decoder: Decoder) => RawJson;

/** A type that reads itself into JSON. Such types are never empty. */
const special = (type: string, rewrite: Rewrite): GoType<RawJson> => ({
  type,
  zero: new RawJson('null'),
  read: (value, _path, decoder) => rewrite(value, decoder),
  write: (value) => value?.json ?? 'null',
  isEmpty: () => false,
});

const RAW_LIST: GoType<unknown[]> = {
  type: '[]json.RawMessage',
  zero: [],
  read(value, path, decoder) {
    if (!Array.isArray(value)) throw decoder.mismatch(value, path, this.type);
    return value;
  },
  write: () => 'null',
  isEmpty: () => false,
};

/** The `type` of a member of a union. */
function typeName(value: unknown, decoder: Decoder): string {
  if (value === null) return '';
  if (!isObject(value)) throw decoder.mismatch(value, [], 'slack.sumtype');
  const type = own(value, 'type') ?? '';
  if (typeof type !== 'string') throw decoder.mismatch(type, ['type'], 'string');
  return type;
}

const isEmptyObject = (value: unknown): boolean => isObject(value) && Object.keys(value).length === 0;

/** Rewrites every item of a list. */
const rewriteItems = (value: unknown, decoder: Decoder, rewrite: Rewrite): RawJson[] =>
  RAW_LIST.read(value, [], decoder).map((item) => rewrite(item, decoder));

/** A list whose empty form is `null`. */
const unionList = (type: string, item: Rewrite): GoType<RawJson> =>
  special(type, (value, decoder) => {
    const items = isEmptyObject(value) ? [] : rewriteItems(value, decoder, item);
    return new RawJson(items.length > 0 ? orderedJson(items) : 'null');
  });

const copy: Rewrite = (value) => new RawJson(orderedJson(value));

/** Rewrites a value with the struct that belongs to its type; `other` handles the types that have none. */
const byType =
  (structs: Readonly<Record<string, string>>, other: (type: string) => Rewrite): Rewrite =>
  (value, decoder) => {
    const type = typeName(value, decoder);
    const struct = own(structs, type);
    return typeof struct === 'string' ? rewriteAs(struct)(value, decoder) : other(type)(value, decoder);
  };

const rewriteAs =
  (struct: string): Rewrite =>
  (value, decoder) => {
    const type = typeOf(struct);
    return new RawJson(type.write(decoder.read(type, value, [])));
  };

const unsupported =
  (kind: string) =>
  (type: string): Rewrite => {
    throw new ArgoError('INVALID_ARGUMENT', `unsupported ${kind} element type ${type}`);
  };

const selects = (prefix: string, struct: string): Record<string, string> =>
  Object.fromEntries(
    ['static', 'external', 'users', 'conversations', 'channels'].map((kind) => [
      `${prefix}${kind}_select`,
      struct,
    ]),
  );

/** Elements that everything with elements knows. */
const COMMON_ELEMENTS = {
  overflow: 'OverflowBlockElement',
  datepicker: 'DatePickerBlockElement',
  timepicker: 'TimePickerBlockElement',
  plain_text_input: 'PlainTextInputBlockElement',
  rich_text_input: 'RichTextInputBlockElement',
  checkboxes: 'CheckboxGroupsBlockElement',
  radio_buttons: 'RadioButtonsBlockElement',
  workflow_button: 'WorkflowButtonBlockElement',
  ...selects('', 'SelectBlockElement'),
  ...selects('multi_', 'MultiSelectBlockElement'),
};
const INPUT_ELEMENTS = {
  ...COMMON_ELEMENTS,
  datetimepicker: 'DateTimePickerBlockElement',
  email_text_input: 'EmailTextInputBlockElement',
  url_text_input: 'URLTextInputBlockElement',
  number_input: 'NumberInputBlockElement',
  file_input: 'FileInputBlockElement',
  feedback_buttons: 'FeedbackButtonsBlockElement',
  icon_button: 'IconButtonBlockElement',
};
const IMAGE_AND_BUTTON = { image: 'ImageBlockElement', button: 'ButtonBlockElement' };

const BLOCKS = {
  actions: 'ActionBlock',
  context: 'ContextBlock',
  context_actions: 'ContextActionsBlock',
  divider: 'DividerBlock',
  file: 'FileBlock',
  header: 'HeaderBlock',
  image: 'ImageBlock',
  input: 'InputBlock',
  markdown: 'MarkdownBlock',
  rich_text: 'RichTextBlock',
  rich_text_input: 'RichTextBlock',
  section: 'SectionBlock',
  call: 'CallBlock',
  video: 'VideoBlock',
  table: 'TableBlock',
  task_card: 'TaskCardBlock',
  alert: 'AlertBlock',
  plan: 'PlanBlock',
  card: 'CardBlock',
  carousel: 'CarouselBlock',
};

const RICH_TEXT = {
  rich_text_section: 'RichTextSection',
  rich_text_list: 'RichTextList',
  rich_text_quote: 'RichTextQuote',
  rich_text_preformatted: 'RichTextPreformatted',
};

const RICH_TEXT_PARTS = {
  text: 'RichTextSectionTextElement',
  channel: 'RichTextSectionChannelElement',
  user: 'RichTextSectionUserElement',
  emoji: 'RichTextSectionEmojiElement',
  link: 'RichTextSectionLinkElement',
  team: 'RichTextSectionTeamElement',
  usergroup: 'RichTextSectionUserGroupElement',
  date: 'RichTextSectionDateElement',
  broadcast: 'RichTextSectionBroadcastElement',
  color: 'RichTextSectionColorElement',
};

const blocks = unionList(
  'slack.Blocks',
  byType(BLOCKS, () => copy),
);

/** `elements` of rich text: unknown ones are kept, and an empty list stays a list. */
const richElements = (structs: Readonly<Record<string, string>>): GoType<RawJson> => {
  const type = special(
    '[]json.RawMessage',
    (value, decoder) =>
      new RawJson(
        orderedJson(
          rewriteItems(
            value,
            decoder,
            byType(structs, () => copy),
          ),
        ),
      ),
  );
  return { ...type, zero: new RawJson('[]'), write: (value) => value?.json ?? '[]' };
};

/** The element of an input is `null` when it has no type. */
const inputElement = special('json.RawMessage', (value, decoder) =>
  value !== null && !isObject(value)
    ? new RawJson('null')
    : byType(INPUT_ELEMENTS, unsupported('block'))(value, decoder),
);

const typeOf = goTypeTable('slack', SLACK_STRUCTS, {
  Blocks: blocks,
  BlockElements: unionList(
    'slack.BlockElements',
    byType({ ...INPUT_ELEMENTS, ...IMAGE_AND_BUTTON }, unsupported('block')),
  ),
  ContextElements: unionList(
    'slack.ContextElements',
    byType(
      { plain_text: 'TextBlockObject', mrkdwn: 'TextBlockObject', image: 'ImageBlockElement' },
      unsupported('context'),
    ),
  ),
  // slack-go drops an accessory that it does not know.
  Accessory: special(
    'slack.Accessory',
    byType({ ...COMMON_ELEMENTS, ...IMAGE_AND_BUTTON }, () => () => new RawJson('null')),
  ),
  BlockElement: { ...inputElement, readsNull: true },
  RichElements: richElements(RICH_TEXT),
  RichParts: richElements(RICH_TEXT_PARTS),
});

const attachments = goSlice(typeOf('Attachment'));

/** The attachments as Slack gets them, `undefined` when the text is `null`. Throws CONFIG_INVALID. */
export function normalizeAttachments(json: string): string | undefined {
  const value = decodeJson(json, attachments);
  return value && attachments.write(value);
}

/** The blocks as Slack gets them. Throws CONFIG_INVALID. */
export function normalizeBlocks(json: string): string {
  const value = decodeJson(json, blocks)?.json ?? 'null';
  return value === 'null' ? '[]' : value;
}
