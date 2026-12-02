# Database fixtures

`current-schema.sql` is representative data for the baseline schema in `db/schema`. `db:verify`
creates an empty database from the baseline and verifies it, then loads this file on a second
database created from the baseline and verifies that.

`authentication-readers.sql` gives the authentication, management and world-authorization reader
roles login passwords for the native runtime tests that connect as them.
