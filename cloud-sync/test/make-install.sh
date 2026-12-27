#!/bin/bash
# install.sql = setup.sql in one transaction, with a plain answer at the end
cd "$(dirname "$0")/.."
{ sed -n '1,/^begin;/p' install.sql; echo; cat setup.sql; printf "\n\ncommit;\n\nselect 'OK: installed. Every sync still runs on the server' as result;\n"; } > install.new && mv install.new install.sql
