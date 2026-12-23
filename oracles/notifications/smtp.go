package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"strings"

	"github.com/argoproj/notifications-engine/pkg/services"
	"sigs.k8s.io/yaml"
)

func init() {
	// Sends a mail to a server that says what the case tells it to.
	handlers["email"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			Options      string                `json:"options"`
			Notification services.Notification `json:"notification"`
			Recipient    string                `json:"recipient"`
			// Extensions that the server offers.
			Extensions []string          `json:"extensions"`
			Replies    map[string]string `json:"replies"`
		}](p)
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		defer listener.Close()
		transcript := make(chan string, 1)
		go func() {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			transcript <- serveSMTP(conn, in.Extensions, in.Replies)
		}()
		_, port, _ := net.SplitHostPort(listener.Addr().String())
		var opts services.EmailOptions
		if err := yaml.Unmarshal([]byte(strings.ReplaceAll(in.Options, "@PORT@", port)), &opts); err != nil {
			return nil, err
		}
		err = services.NewEmailService(opts).Send(in.Notification, services.Destination{Recipient: in.Recipient})
		return map[string]any{"transcript": <-transcript}, err
	}
}

func serveSMTP(conn net.Conn, extensions []string, replies map[string]string) string {
	defer conn.Close()
	var log strings.Builder
	reader := bufio.NewReader(conn)
	fmt.Fprint(conn, "220 mail.example.com ESMTP\r\n")
	data := false
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return log.String()
		}
		log.WriteString(line)
		if data {
			if line == ".\r\n" {
				data = false
				fmt.Fprint(conn, "250 queued\r\n")
			}
			continue
		}
		verb := strings.ToUpper(strings.Fields(line + " x")[0])
		reply, ok := replies[verb]
		switch {
		case ok:
		case verb == "EHLO":
			lines := append([]string{"mail.example.com"}, extensions...)
			for i, l := range lines {
				separator := "-"
				if i == len(lines)-1 {
					separator = " "
				}
				reply += "250" + separator + l + "\r\n"
			}
			reply = strings.TrimSuffix(reply, "\r\n")
		case verb == "DATA":
			reply = "354 go ahead"
		case verb == "AUTH":
			reply = "235 ok"
			if strings.HasPrefix(line, "AUTH LOGIN") {
				reply = "334 VXNlcm5hbWU6"
			}
			if strings.HasPrefix(line, "AUTH CRAM-MD5") {
				reply = "334 PDE4OTYuNjk3MTcwOTUyQHBvc3RvZmZpY2UucmVzdG9uLm1jaS5uZXQ+"
			}
		case verb == "QUIT":
			fmt.Fprint(conn, "221 bye\r\n")
			return log.String()
		default:
			reply = "250 ok"
			if line == "dXNlcg==\r\n" {
				reply = "334 UGFzc3dvcmQ6"
			} else if strings.HasSuffix(line, "\r\n") && len(strings.Fields(line)) == 1 && !strings.EqualFold(verb, "RSET") {
				reply = "235 ok"
			}
		}
		if verb == "DATA" && strings.HasPrefix(reply, "354") {
			data = true
		}
		fmt.Fprint(conn, reply+"\r\n")
	}
}
