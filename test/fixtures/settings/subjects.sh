#!/bin/sh
# Writes certificates with unusual subjects and kinds of keys to the standard output.
gen() {
  openssl req -x509 -newkey $1 -nodes -keyout /dev/null -days 36500 -subj "$2" -utf8 -multivalue-rdn -set_serial 1
}
gen rsa:1024 "/C=DE/O=Example, Inc./OU=A\\+B/CN=git.example.com"
gen "ec -pkeyopt ec_paramgen_curve:P-256" "/CN=a.example.com/emailAddress=x@example.com/O=One/O=Two/ST=S/L=T/street=Main 1/postalCode=5/serialNumber=7"
gen ed25519 '/O= #x <y>;"z" /CN=Ümläut'
gen rsa:1024 "/DC=org/DC=example/CN=one+CN=two/UID=5"
gen ed25519 "/"
gen rsa-pss "/CN=pss.example.com"
