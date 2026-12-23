package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"

	"github.com/argoproj/notifications-engine/pkg/services"
	"sigs.k8s.io/yaml"
)

func init() {
	// Publishes a message to a NATS server that sends the given INFO and answers to PING.
	handlers["nats"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			Options   string `json:"options"`
			Message   string `json:"message"`
			Recipient string `json:"recipient"`
			Info      string `json:"info"`
			// Reply comes after CONNECT instead of PONG.
			Reply string `json:"reply"`
		}](p)
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		transcripts := make(chan string, 100)
		go func() {
			defer close(transcripts)
			for {
				conn, err := listener.Accept()
				if err != nil {
					return
				}
				transcripts <- serveNats(conn, in.Info, in.Reply)
			}
		}()
		_, port, _ := net.SplitHostPort(listener.Addr().String())
		var opts services.NatsOptions
		if err := yaml.Unmarshal([]byte(strings.ReplaceAll(in.Options, "@PORT@", port)), &opts); err != nil {
			return nil, err
		}
		err = services.NewNatsService(opts).Send(services.Notification{Message: in.Message}, services.Destination{Recipient: in.Recipient})
		listener.Close()
		res := []string{}
		for transcript := range transcripts {
			res = append(res, transcript)
		}
		return map[string]any{"transcripts": res}, err
	}
}

func serveNats(conn net.Conn, info string, answer string) string {
	defer conn.Close()
	var log strings.Builder
	reader := bufio.NewReader(conn)
	fmt.Fprintf(conn, "INFO %s\r\n", info)
	for {
		line, err := reader.ReadString('\n')
		log.WriteString(line)
		if err != nil {
			return log.String()
		}
		fields := strings.Fields(line)
		switch {
		case len(fields) == 0:
		case fields[0] == "PING":
			if answer == "" {
				answer = "PONG"
			}
			fmt.Fprintf(conn, "%s\r\n", answer)
		case strings.HasSuffix(fields[0], "PUB"):
			size, _ := strconv.Atoi(fields[len(fields)-1])
			data := make([]byte, size+2)
			_, _ = io.ReadFull(reader, data)
			log.Write(data)
		}
	}
}
