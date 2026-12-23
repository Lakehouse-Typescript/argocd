package main

import (
	"encoding/json"
	"reflect"
	"strings"

	"github.com/slack-go/slack"
	chat "google.golang.org/api/chat/v1"
)

var marshaler = reflect.TypeOf((*json.Marshaler)(nil)).Elem()
var unmarshaler = reflect.TypeOf((*json.Unmarshaler)(nil)).Elem()

type typeDump struct {
	types  map[string][]string
	custom map[string]string
}

func (s *typeDump) name(t reflect.Type) string {
	switch t.Kind() {
	case reflect.Pointer:
		return "*" + s.name(t.Elem())
	case reflect.Slice:
		if t == reflect.TypeOf(json.RawMessage{}) {
			return "raw"
		}
		return "[]" + s.name(t.Elem())
	case reflect.Map:
		return "map[" + s.name(t.Key()) + "]" + s.name(t.Elem())
	case reflect.Interface:
		if t.NumMethod() == 0 {
			return "any"
		}
		return "interface:" + t.Name()
	case reflect.Struct:
		s.add(t)
		return t.Name()
	}
	return t.Kind().String()
}

func (s *typeDump) add(t reflect.Type) {
	if _, ok := s.types[t.Name()]; ok {
		return
	}
	p := reflect.PointerTo(t)
	custom := ""
	if t.Implements(marshaler) {
		custom += "marshal "
	} else if p.Implements(marshaler) {
		custom += "marshal* "
	}
	if p.Implements(unmarshaler) {
		custom += "unmarshal"
	}
	if custom != "" {
		s.custom[t.Name()] = custom
	}
	fields := []string{}
	s.types[t.Name()] = fields
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		tag, ok := f.Tag.Lookup("json")
		if tag == "-" || (!f.IsExported() && !f.Anonymous) {
			continue
		}
		name, options, _ := strings.Cut(tag, ",")
		if !ok || name == "" {
			if f.Anonymous {
				fields = append(fields, "..."+s.name(f.Type))
				continue
			}
			name = f.Name
		}
		if strings.Contains(options, "omitempty") {
			name += "?"
		}
		typeName := s.name(f.Type)
		if strings.Contains(options, "string") {
			typeName = "quoted " + typeName
		}
		fields = append(fields, name+":"+typeName)
	}
	s.types[t.Name()] = fields
}

func init() {
	handlers["schema"] = func(p json.RawMessage) (any, error) {
		res := map[string]any{}
		for name, roots := range map[string][]any{
			"slack": {
				slack.Attachment{}, slack.ActionBlock{}, slack.ContextBlock{}, slack.ContextActionsBlock{}, slack.DividerBlock{}, slack.FileBlock{},
				slack.HeaderBlock{}, slack.ImageBlock{}, slack.InputBlock{}, slack.MarkdownBlock{}, slack.RichTextBlock{}, slack.SectionBlock{},
				slack.CallBlock{}, slack.VideoBlock{}, slack.TableBlock{}, slack.TaskCardBlock{}, slack.AlertBlock{}, slack.PlanBlock{},
				slack.CardBlock{}, slack.CarouselBlock{},
				slack.ImageBlockElement{}, slack.ButtonBlockElement{}, slack.OverflowBlockElement{}, slack.DatePickerBlockElement{},
				slack.TimePickerBlockElement{}, slack.DateTimePickerBlockElement{}, slack.PlainTextInputBlockElement{},
				slack.RichTextInputBlockElement{}, slack.EmailTextInputBlockElement{}, slack.URLTextInputBlockElement{},
				slack.NumberInputBlockElement{}, slack.CheckboxGroupsBlockElement{}, slack.RadioButtonsBlockElement{},
				slack.SelectBlockElement{}, slack.MultiSelectBlockElement{}, slack.FileInputBlockElement{}, slack.WorkflowButtonBlockElement{},
				slack.FeedbackButtonsBlockElement{}, slack.IconButtonBlockElement{}, slack.TextBlockObject{},
				slack.RichTextSection{}, slack.RichTextList{}, slack.RichTextQuote{}, slack.RichTextPreformatted{},
				slack.RichTextSectionTextElement{}, slack.RichTextSectionChannelElement{}, slack.RichTextSectionUserElement{},
				slack.RichTextSectionEmojiElement{}, slack.RichTextSectionLinkElement{}, slack.RichTextSectionTeamElement{},
				slack.RichTextSectionUserGroupElement{}, slack.RichTextSectionDateElement{}, slack.RichTextSectionBroadcastElement{},
				slack.RichTextSectionColorElement{},
			},
			"googlechat": {chat.Card{}, chat.GoogleAppsCardV1Card{}},
		} {
			s := typeDump{types: map[string][]string{}, custom: map[string]string{}}
			for _, root := range roots {
				s.add(reflect.TypeOf(root))
			}
			res[name] = map[string]any{"types": s.types, "custom": s.custom}
		}
		return res, nil
	}
}
