/** The structs of attachments and blocks in slack-go v0.23.1: field names with their Go types. */
export const SLACK_STRUCTS: Readonly<Record<string, string>> = {
  ActionBlock: 'type:string, block_id?:string, elements:*BlockElements',
  AlertBlock: 'type:string, text:*TextBlockObject, level?:string, block_id?:string',
  Attachment:
    'color?:string, fallback?:string, callback_id?:string, id?:int, author_id?:string, author_name?:string, author_subname?:string, author_link?:string, author_icon?:string, title?:string, title_link?:string, pretext?:string, text?:string, image_url?:string, image_bytes?:int, image_height?:int, image_width?:int, thumb_url?:string, service_name?:string, service_icon?:string, from_url?:string, original_url?:string, fields?:[]AttachmentField, actions?:[]AttachmentAction, mrkdwn_in?:[]string, blocks?:Blocks, footer?:string, footer_icon?:string, ts?:number',
  AttachmentAction:
    'name:string, text:string, style?:string, type:string, value?:string, data_source?:string, min_query_length?:int, options?:[]AttachmentActionOption, selected_options?:[]AttachmentActionOption, option_groups?:[]AttachmentActionOptionGroup, confirm?:*ConfirmationField, url?:string',
  AttachmentActionOption: 'text:string, value:string, description?:string',
  AttachmentActionOptionGroup: 'text:string, options:[]AttachmentActionOption',
  AttachmentField: 'title:string, value:string, short:bool',
  ButtonBlockElement:
    'type?:string, text:*TextBlockObject, action_id?:string, url?:string, value?:string, confirm?:*ConfirmationBlockObject, style?:string',
  CallBlock:
    'type:string, block_id?:string, call_id:string, call?:*CallBlockData, api_decoration_available?:bool',
  CallBlockData: 'v1?:*CallBlockDataV1, media_backend_type?:string',
  CallBlockDataV1:
    'id:string, app_id?:string, app_icon_urls?:*CallBlockIconURLs, date_start:int64, date_end:int64, active_participants?:[]CallParticipant, all_participants?:[]CallParticipant, display_id?:string, join_url?:string, desktop_app_join_url?:string, name?:string, created_by?:string, channels?:[]string, is_dm_call:bool, was_rejected:bool, was_missed:bool, was_accepted:bool, has_ended:bool',
  CallBlockIconURLs:
    'image_32?:string, image_36?:string, image_48?:string, image_64?:string, image_72?:string, image_96?:string, image_128?:string, image_192?:string, image_512?:string, image_1024?:string, image_original?:string',
  CallParticipant: 'slack_id?:string, external_id?:string, display_name?:string, avatar_url?:string',
  CardBlock:
    'type:string, block_id?:string, hero_image?:*ImageBlockElement, icon?:*ImageBlockElement, title?:*TextBlockObject, subtitle?:*TextBlockObject, body?:*TextBlockObject, actions?:*BlockElements',
  CarouselBlock: 'type:string, block_id?:string, elements:[]*CardBlock',
  CheckboxGroupsBlockElement:
    'type:string, action_id?:string, options:[]*OptionBlockObject, initial_options?:[]*OptionBlockObject, confirm?:*ConfirmationBlockObject, focus_on_load?:bool',
  ColumnSetting: 'align:string, is_wrapped:bool',
  ConfirmationBlockObject:
    'title:*TextBlockObject, text:*TextBlockObject, confirm:*TextBlockObject, deny?:*TextBlockObject, style?:string',
  ConfirmationField: 'title?:string, text:string, ok_text?:string, dismiss_text?:string',
  ContextActionsBlock: 'type:string, block_id?:string, elements:*BlockElements',
  ContextBlock: 'type:string, block_id?:string, elements:ContextElements',
  CustomizableInputParameter: 'name:string, value:string',
  DatePickerBlockElement:
    'type:string, action_id?:string, placeholder?:*TextBlockObject, initial_date?:string, confirm?:*ConfirmationBlockObject, focus_on_load?:bool',
  DateTimePickerBlockElement:
    'type:string, action_id?:string, initial_date_time?:int64, confirm?:*ConfirmationBlockObject, focus_on_load?:bool',
  DispatchActionConfig: 'trigger_actions_on?:[]string',
  DividerBlock: 'type:string, block_id?:string',
  EmailTextInputBlockElement:
    'type:string, action_id?:string, placeholder?:*TextBlockObject, initial_value?:string, dispatch_action_config?:*DispatchActionConfig, focus_on_load?:bool',
  FeedbackButton: 'text:*TextBlockObject, value:string, accessibility_label?:string',
  FeedbackButtonsBlockElement:
    'type:string, action_id?:string, positive_button:*FeedbackButton, negative_button:*FeedbackButton',
  FileBlock: 'type:string, block_id?:string, external_id:string, source:string',
  FileInputBlockElement: 'type:string, action_id?:string, filetypes?:[]string, max_files?:int',
  HeaderBlock: 'type:string, text?:*TextBlockObject, block_id?:string',
  IconButtonBlockElement:
    'type:string, icon:string, text:*TextBlockObject, action_id?:string, value?:string, confirm?:*ConfirmationBlockObject, accessibility_label?:string, visible_to_user_ids?:[]string',
  ImageBlock:
    'type:string, image_url?:string, alt_text:string, block_id?:string, title?:*TextBlockObject, slack_file?:*SlackFileObject',
  ImageBlockElement: 'type:string, image_url?:*string, alt_text:string, slack_file?:*SlackFileObject',
  InputBlock:
    'type:string, block_id?:string, label:*TextBlockObject, element:BlockElement, hint?:*TextBlockObject, optional?:bool, dispatch_action?:bool',
  MarkdownBlock: 'type:string, block_id?:string, text:string',
  MultiSelectBlockElement:
    'type?:string, placeholder?:*TextBlockObject, action_id?:string, options?:[]*OptionBlockObject, option_groups?:[]*OptionGroupBlockObject, initial_options?:[]*OptionBlockObject, initial_users?:[]string, initial_conversations?:[]string, initial_channels?:[]string, filter?:*SelectBlockElementFilter, min_query_length?:*int, max_selected_items?:*int, confirm?:*ConfirmationBlockObject, focus_on_load?:bool',
  NumberInputBlockElement:
    'type:string, is_decimal_allowed:bool, action_id?:string, placeholder?:*TextBlockObject, initial_value?:string, min_value?:string, max_value?:string, dispatch_action_config?:*DispatchActionConfig, focus_on_load?:bool',
  OptionBlockObject: 'text:*TextBlockObject, value:string, description?:*TextBlockObject, url?:string',
  OptionGroupBlockObject: 'label?:*TextBlockObject, options:[]*OptionBlockObject',
  OverflowBlockElement:
    'type:string, action_id?:string, options:[]*OptionBlockObject, confirm?:*ConfirmationBlockObject',
  PlainTextInputBlockElement:
    'type:string, action_id?:string, placeholder?:*TextBlockObject, initial_value?:string, multiline?:bool, min_length?:int, max_length?:int, dispatch_action_config?:*DispatchActionConfig, focus_on_load?:bool',
  PlanBlock: 'type:string, block_id?:string, title:string, tasks?:[]TaskCardBlock',
  RadioButtonsBlockElement:
    'type:string, action_id?:string, options:[]*OptionBlockObject, initial_option?:*OptionBlockObject, confirm?:*ConfirmationBlockObject, focus_on_load?:bool',
  RichTextBlock: 'type:string, block_id?:string, elements:RichElements',
  RichTextInputBlockElement:
    'type:string, action_id?:string, placeholder?:*TextBlockObject, initial_value?:*RichTextBlock, dispatch_action_config?:*DispatchActionConfig, focus_on_load?:bool',
  RichTextList: 'type:string, elements:RichElements, style:string, indent:int, border:int, offset:int',
  RichTextPreformatted: 'type:string, elements:RichParts, border:int, language?:string',
  RichTextQuote: 'type:string, elements:RichParts, border?:int',
  RichTextSection: 'type:string, elements:RichParts',
  RichTextSectionBroadcastElement: 'type:string, range:string',
  RichTextSectionChannelElement: 'type:string, channel_id:string, style?:*RichTextSectionTextStyle',
  RichTextSectionColorElement: 'type:string, value:string',
  RichTextSectionDateElement: 'type:string, timestamp:int64, format:string, url?:*string, fallback?:*string',
  RichTextSectionEmojiElement:
    'type:string, name:string, skin_tone?:int, unicode?:string, style?:*RichTextSectionTextStyle',
  RichTextSectionLinkElement: 'type:string, url:string, text?:string, style?:*RichTextSectionTextStyle',
  RichTextSectionTeamElement: 'type:string, team_id:string, style?:*RichTextSectionTextStyle',
  RichTextSectionTextElement: 'type:string, text:string, style?:*RichTextSectionTextStyle',
  RichTextSectionTextStyle:
    'bold?:bool, italic?:bool, strike?:bool, code?:bool, underline?:bool, highlight?:bool, client_highlight?:bool, unlink?:bool',
  RichTextSectionUserElement: 'type:string, user_id:string, style?:*RichTextSectionTextStyle',
  RichTextSectionUserGroupElement: 'type:string, usergroup_id:string, style?:*RichTextSectionTextStyle',
  SectionBlock:
    'type:string, text?:*TextBlockObject, block_id?:string, fields?:[]*TextBlockObject, accessory?:*Accessory, expand?:bool',
  SelectBlockElement:
    'type?:string, placeholder?:*TextBlockObject, action_id?:string, options?:[]*OptionBlockObject, option_groups?:[]*OptionGroupBlockObject, initial_option?:*OptionBlockObject, initial_user?:string, initial_conversation?:string, initial_channel?:string, default_to_current_conversation?:bool, response_url_enabled?:bool, filter?:*SelectBlockElementFilter, min_query_length?:*int, confirm?:*ConfirmationBlockObject, focus_on_load?:bool',
  SelectBlockElementFilter:
    'include?:[]string, exclude_external_shared_channels?:bool, exclude_bot_users?:bool',
  SlackFileObject: 'id?:string, url?:string',
  TableBlock: 'type:string, block_id?:string, rows:[][]*RichTextBlock, column_settings?:[]ColumnSetting',
  TaskCardBlock:
    'type:string, block_id?:string, task_id:string, title:string, status?:string, details?:*RichTextBlock, output?:*RichTextBlock, sources?:[]TaskCardSource',
  TaskCardSource: 'type:string, url:string, text:string',
  TextBlockObject: 'type:string, text:string, emoji?:*bool, verbatim?:bool',
  TimePickerBlockElement:
    'type:string, action_id?:string, placeholder?:*TextBlockObject, initial_time?:string, confirm?:*ConfirmationBlockObject, timezone?:string, focus_on_load?:bool',
  URLTextInputBlockElement:
    'type:string, action_id?:string, placeholder?:*TextBlockObject, initial_value?:string, dispatch_action_config?:*DispatchActionConfig, focus_on_load?:bool',
  VideoBlock:
    'type:string, video_url:string, thumbnail_url:string, alt_text:string, title:*TextBlockObject, block_id?:string, title_url?:string, author_name?:string, provider_name?:string, provider_icon_url?:string, description?:*TextBlockObject',
  Workflow: 'trigger:*WorkflowTrigger',
  WorkflowButtonBlockElement:
    'type:string, text:*TextBlockObject, workflow:*Workflow, action_id:string, style?:string, accessibility_label?:string',
  WorkflowTrigger: 'url:string, customizable_input_parameters?:[]CustomizableInputParameter',
};
