/** The structs of cards in google.golang.org/api/chat/v1: field names with their Go types. */
export const GOOGLE_CHAT_STRUCTS: Readonly<Record<string, string>> = {
  ActionParameter: 'key?:string, value?:string',
  Button: 'imageButton?:*ImageButton, textButton?:*TextButton',
  Card: 'cardActions?:[]*CardAction, header?:*CardHeader, name?:string, sections?:[]*Section',
  CardAction: 'actionLabel?:string, onClick?:*OnClick',
  CardHeader: 'imageStyle?:string, imageUrl?:string, subtitle?:string, title?:string',
  ChatClientDataSourceMarkup: 'spaceDataSource?:*SpaceDataSource',
  Color: 'alpha?:float64, blue?:float64, green?:float64, red?:float64',
  FormAction: 'actionMethodName?:string, parameters?:[]*ActionParameter',
  GoogleAppsCardV1Action:
    'allWidgetsAreRequired?:bool, function?:string, interaction?:string, loadIndicator?:string, parameters?:[]*GoogleAppsCardV1ActionParameter, persistValues?:bool, requiredWidgets?:[]string',
  GoogleAppsCardV1ActionParameter: 'key?:string, value?:string',
  GoogleAppsCardV1BorderStyle: 'cornerRadius?:int64, strokeColor?:*Color, type?:string',
  GoogleAppsCardV1Button:
    'altText?:string, color?:*Color, disabled?:bool, icon?:*GoogleAppsCardV1Icon, onClick?:*GoogleAppsCardV1OnClick, text?:string, type?:string',
  GoogleAppsCardV1ButtonList: 'buttons?:[]*GoogleAppsCardV1Button',
  GoogleAppsCardV1Card:
    'cardActions?:[]*GoogleAppsCardV1CardAction, displayStyle?:string, expressionData?:[]*GoogleAppsCardV1ExpressionData, fixedFooter?:*GoogleAppsCardV1CardFixedFooter, header?:*GoogleAppsCardV1CardHeader, name?:string, peekCardHeader?:*GoogleAppsCardV1CardHeader, sectionDividerStyle?:string, sections?:[]*GoogleAppsCardV1Section',
  GoogleAppsCardV1CardAction: 'actionLabel?:string, onClick?:*GoogleAppsCardV1OnClick',
  GoogleAppsCardV1CardFixedFooter:
    'primaryButton?:*GoogleAppsCardV1Button, secondaryButton?:*GoogleAppsCardV1Button',
  GoogleAppsCardV1CardHeader:
    'imageAltText?:string, imageType?:string, imageUrl?:string, subtitle?:string, title?:string',
  GoogleAppsCardV1Carousel: 'carouselCards?:[]*GoogleAppsCardV1CarouselCard',
  GoogleAppsCardV1CarouselCard:
    'footerWidgets?:[]*GoogleAppsCardV1NestedWidget, widgets?:[]*GoogleAppsCardV1NestedWidget',
  GoogleAppsCardV1Chip:
    'altText?:string, disabled?:bool, enabled?:bool, icon?:*GoogleAppsCardV1Icon, label?:string, onClick?:*GoogleAppsCardV1OnClick',
  GoogleAppsCardV1ChipList: 'chips?:[]*GoogleAppsCardV1Chip, layout?:string',
  GoogleAppsCardV1CollapseControl:
    'collapseButton?:*GoogleAppsCardV1Button, expandButton?:*GoogleAppsCardV1Button, horizontalAlignment?:string',
  GoogleAppsCardV1Column:
    'horizontalAlignment?:string, horizontalSizeStyle?:string, verticalAlignment?:string, widgets?:[]*GoogleAppsCardV1Widgets',
  GoogleAppsCardV1Columns: 'columnItems?:[]*GoogleAppsCardV1Column',
  GoogleAppsCardV1CommonWidgetAction: 'updateVisibilityAction?:*GoogleAppsCardV1UpdateVisibilityAction',
  GoogleAppsCardV1Condition:
    'actionRuleId?:string, expressionDataCondition?:*GoogleAppsCardV1ExpressionDataCondition',
  GoogleAppsCardV1DataSourceConfig:
    'minCharactersTrigger?:int64, platformDataSource?:*GoogleAppsCardV1PlatformDataSource, remoteDataSource?:*GoogleAppsCardV1Action',
  GoogleAppsCardV1DateTimePicker:
    'hostAppDataSource?:*HostAppDataSourceMarkup, label?:string, name?:string, onChangeAction?:*GoogleAppsCardV1Action, timezoneOffsetDate?:int64, type?:string, valueMsEpoch?:quoted',
  GoogleAppsCardV1DecoratedText:
    'bottomLabel?:string, bottomLabelText?:*GoogleAppsCardV1TextParagraph, button?:*GoogleAppsCardV1Button, contentText?:*GoogleAppsCardV1TextParagraph, endIcon?:*GoogleAppsCardV1Icon, icon?:*GoogleAppsCardV1Icon, onClick?:*GoogleAppsCardV1OnClick, startIcon?:*GoogleAppsCardV1Icon, startIconVerticalAlignment?:string, switchControl?:*GoogleAppsCardV1SwitchControl, text?:string, topLabel?:string, topLabelText?:*GoogleAppsCardV1TextParagraph, wrapText?:bool',
  GoogleAppsCardV1Divider: '',
  GoogleAppsCardV1EventAction:
    'actionRuleId?:string, commonWidgetAction?:*GoogleAppsCardV1CommonWidgetAction, postEventTriggers?:[]*GoogleAppsCardV1Trigger',
  GoogleAppsCardV1ExpressionData:
    'conditions?:[]*GoogleAppsCardV1Condition, eventActions?:[]*GoogleAppsCardV1EventAction, expression?:string, id?:string',
  GoogleAppsCardV1ExpressionDataCondition: 'conditionType?:string',
  GoogleAppsCardV1Grid:
    'borderStyle?:*GoogleAppsCardV1BorderStyle, columnCount?:int64, items?:[]*GoogleAppsCardV1GridItem, onClick?:*GoogleAppsCardV1OnClick, title?:string',
  GoogleAppsCardV1GridItem:
    'id?:string, image?:*GoogleAppsCardV1ImageComponent, layout?:string, subtitle?:string, title?:string',
  GoogleAppsCardV1Icon:
    'altText?:string, iconUrl?:string, imageType?:string, knownIcon?:string, materialIcon?:*GoogleAppsCardV1MaterialIcon',
  GoogleAppsCardV1Image: 'altText?:string, imageUrl?:string, onClick?:*GoogleAppsCardV1OnClick',
  GoogleAppsCardV1ImageComponent:
    'altText?:string, borderStyle?:*GoogleAppsCardV1BorderStyle, cropStyle?:*GoogleAppsCardV1ImageCropStyle, imageUri?:string',
  GoogleAppsCardV1ImageCropStyle: 'aspectRatio?:float64, type?:string',
  GoogleAppsCardV1MaterialIcon: 'fill?:bool, grade?:int64, name?:string, weight?:int64',
  GoogleAppsCardV1NestedWidget:
    'buttonList?:*GoogleAppsCardV1ButtonList, image?:*GoogleAppsCardV1Image, textParagraph?:*GoogleAppsCardV1TextParagraph',
  GoogleAppsCardV1OnClick:
    'action?:*GoogleAppsCardV1Action, card?:*GoogleAppsCardV1Card, openDynamicLinkAction?:*GoogleAppsCardV1Action, openLink?:*GoogleAppsCardV1OpenLink, overflowMenu?:*GoogleAppsCardV1OverflowMenu',
  GoogleAppsCardV1OpenLink: 'onClose?:string, openAs?:string, url?:string',
  GoogleAppsCardV1OverflowMenu: 'items?:[]*GoogleAppsCardV1OverflowMenuItem',
  GoogleAppsCardV1OverflowMenuItem:
    'disabled?:bool, onClick?:*GoogleAppsCardV1OnClick, startIcon?:*GoogleAppsCardV1Icon, text?:string',
  GoogleAppsCardV1PlatformDataSource: 'commonDataSource?:string, hostAppDataSource?:*HostAppDataSourceMarkup',
  GoogleAppsCardV1Section:
    'collapseControl?:*GoogleAppsCardV1CollapseControl, collapsible?:bool, header?:string, id?:string, uncollapsibleWidgetsCount?:int64, widgets?:[]*GoogleAppsCardV1Widget',
  GoogleAppsCardV1SelectionInput:
    'dataSourceConfigs?:[]*GoogleAppsCardV1DataSourceConfig, externalDataSource?:*GoogleAppsCardV1Action, hintText?:string, items?:[]*GoogleAppsCardV1SelectionItem, label?:string, multiSelectMaxSelectedItems?:int64, multiSelectMinQueryLength?:int64, name?:string, onChangeAction?:*GoogleAppsCardV1Action, platformDataSource?:*GoogleAppsCardV1PlatformDataSource, type?:string',
  GoogleAppsCardV1SelectionItem:
    'bottomText?:string, selected?:bool, startIconUri?:string, text?:string, value?:string',
  GoogleAppsCardV1SuggestionItem: 'text?:string',
  GoogleAppsCardV1Suggestions: 'items?:[]*GoogleAppsCardV1SuggestionItem',
  GoogleAppsCardV1SwitchControl:
    'controlType?:string, name?:string, onChangeAction?:*GoogleAppsCardV1Action, selected?:bool, value?:string',
  GoogleAppsCardV1TextInput:
    'autoCompleteAction?:*GoogleAppsCardV1Action, hintText?:string, hostAppDataSource?:*HostAppDataSourceMarkup, initialSuggestions?:*GoogleAppsCardV1Suggestions, label?:string, name?:string, onChangeAction?:*GoogleAppsCardV1Action, placeholderText?:string, type?:string, validation?:*GoogleAppsCardV1Validation, value?:string',
  GoogleAppsCardV1TextParagraph: 'maxLines?:int64, text?:string, textSyntax?:string',
  GoogleAppsCardV1Trigger: 'actionRuleId?:string',
  GoogleAppsCardV1UpdateVisibilityAction: 'visibility?:string',
  GoogleAppsCardV1Validation: 'characterLimit?:int64, inputType?:string',
  GoogleAppsCardV1Widget:
    'buttonList?:*GoogleAppsCardV1ButtonList, carousel?:*GoogleAppsCardV1Carousel, chipList?:*GoogleAppsCardV1ChipList, columns?:*GoogleAppsCardV1Columns, dateTimePicker?:*GoogleAppsCardV1DateTimePicker, decoratedText?:*GoogleAppsCardV1DecoratedText, divider?:*GoogleAppsCardV1Divider, eventActions?:[]*GoogleAppsCardV1EventAction, grid?:*GoogleAppsCardV1Grid, horizontalAlignment?:string, id?:string, image?:*GoogleAppsCardV1Image, selectionInput?:*GoogleAppsCardV1SelectionInput, textInput?:*GoogleAppsCardV1TextInput, textParagraph?:*GoogleAppsCardV1TextParagraph, visibility?:string',
  GoogleAppsCardV1Widgets:
    'buttonList?:*GoogleAppsCardV1ButtonList, chipList?:*GoogleAppsCardV1ChipList, dateTimePicker?:*GoogleAppsCardV1DateTimePicker, decoratedText?:*GoogleAppsCardV1DecoratedText, image?:*GoogleAppsCardV1Image, selectionInput?:*GoogleAppsCardV1SelectionInput, textInput?:*GoogleAppsCardV1TextInput, textParagraph?:*GoogleAppsCardV1TextParagraph',
  HostAppDataSourceMarkup:
    'chatDataSource?:*ChatClientDataSourceMarkup, workflowDataSource?:*WorkflowDataSourceMarkup',
  Image: 'aspectRatio?:float64, imageUrl?:string, onClick?:*OnClick',
  ImageButton: 'icon?:string, iconUrl?:string, name?:string, onClick?:*OnClick',
  KeyValue:
    'bottomLabel?:string, button?:*Button, content?:string, contentMultiline?:bool, icon?:string, iconUrl?:string, onClick?:*OnClick, topLabel?:string',
  OnClick: 'action?:*FormAction, openLink?:*OpenLink',
  OpenLink: 'url?:string',
  Section: 'header?:string, widgets?:[]*WidgetMarkup',
  SpaceDataSource: 'defaultToCurrentSpace?:bool',
  TextButton: 'onClick?:*OnClick, text?:string',
  TextParagraph: 'text?:string',
  WidgetMarkup: 'buttons?:[]*Button, image?:*Image, keyValue?:*KeyValue, textParagraph?:*TextParagraph',
  WorkflowDataSourceMarkup: 'includeVariables?:bool, type?:string',
};
