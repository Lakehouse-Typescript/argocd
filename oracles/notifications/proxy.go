package main

import (
	"bufio"
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// response is what the fake server answers.
type response struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

// record is one request as it came over the wire.
type record struct {
	Host string `json:"host"`
	Raw  string `json:"raw"`
}

type session struct {
	sync.Mutex
	responses []response
	records   []record
}

var current = &session{}

// next stores a request and returns the answer for it. The last answer is repeated.
func (s *session) next(r record) response {
	s.Lock()
	defer s.Unlock()
	s.records = append(s.records, r)
	if len(s.responses) == 0 {
		return response{Status: 200}
	}
	res := s.responses[0]
	if len(s.responses) > 1 {
		s.responses = s.responses[1:]
	}
	return res
}

func certificates() (*x509.Certificate, *ecdsa.PrivateKey) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "oracle"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		panic(err)
	}
	ca, _ := x509.ParseCertificate(der)
	file, err := os.CreateTemp("", "oracle-ca-*.pem")
	if err != nil {
		panic(err)
	}
	_ = pem.Encode(file, &pem.Block{Type: "CERTIFICATE", Bytes: der})
	file.Close()
	os.Setenv("SSL_CERT_FILE", file.Name())
	os.Setenv("SSL_CERT_DIR", "/nonexistent")
	return ca, key
}

// startProxy starts a proxy that all requests to https:// addresses go through and that answers them itself.
func startProxy() {
	ca, caKey := certificates()
	serverKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	config := &tls.Config{GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		template := &x509.Certificate{
			SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "server"},
			NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), DNSNames: []string{hello.ServerName},
		}
		der, err := x509.CreateCertificate(rand.Reader, template, ca, &serverKey.PublicKey, caKey)
		return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: serverKey}, err
	}}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"} {
		os.Setenv(name, "http://"+listener.Addr().String())
	}
	os.Unsetenv("NO_PROXY")
	os.Unsetenv("no_proxy")
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				reader := bufio.NewReader(conn)
				head, body, err := readRequest(reader)
				if err != nil {
					return
				}
				line := strings.Fields(head)
				if line[0] != "CONNECT" {
					answer(conn, reader, "plain:"+line[1], head+body)
					return
				}
				fmt.Fprint(conn, "HTTP/1.1 200 OK\r\n\r\n")
				secure := tls.Server(conn, config)
				answer(secure, bufio.NewReader(secure), line[1], "")
			}()
		}
	}()
}

func answer(conn io.Writer, reader *bufio.Reader, host string, first string) {
	for {
		raw := first
		first = ""
		if raw == "" {
			head, body, err := readRequest(reader)
			if err != nil {
				return
			}
			raw = head + body
		}
		res := current.next(record{Host: host, Raw: raw})
		var out bytes.Buffer
		fmt.Fprintf(&out, "HTTP/1.1 %d Status\r\nContent-Length: %d\r\n", res.Status, len(res.Body))
		for k, v := range res.Headers {
			fmt.Fprintf(&out, "%s: %s\r\n", k, v)
		}
		out.WriteString("\r\n" + res.Body)
		if _, err := conn.Write(out.Bytes()); err != nil {
			return
		}
	}
}

// readRequest reads one HTTP request without changing any byte.
func readRequest(reader *bufio.Reader) (string, string, error) {
	var head strings.Builder
	length, chunked := 0, false
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return "", "", err
		}
		head.WriteString(line)
		if line == "\r\n" {
			break
		}
		name, value, _ := strings.Cut(strings.TrimSpace(line), ":")
		switch strings.ToLower(name) {
		case "content-length":
			length, _ = strconv.Atoi(strings.TrimSpace(value))
		case "transfer-encoding":
			chunked = true
		}
	}
	if chunked {
		var body strings.Builder
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return "", "", err
			}
			body.WriteString(line)
			size, _ := strconv.ParseInt(strings.TrimSpace(line), 16, 64)
			data := make([]byte, size+2)
			if _, err := io.ReadFull(reader, data); err != nil {
				return "", "", err
			}
			body.Write(data)
			if size == 0 {
				return head.String(), body.String(), nil
			}
		}
	}
	body := make([]byte, length)
	_, err := io.ReadFull(reader, body)
	return head.String(), string(body), err
}
