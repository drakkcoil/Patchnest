import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ldapUserFilter, readLdapConfig } from '../dist/auth/ldap.js';

const base = {
  PATCHNEST_LDAP_URL: 'ldaps://directory.example.com:636',
  PATCHNEST_LDAP_BIND_DN: 'cn=patchnest-reader,ou=service,dc=example,dc=com',
  PATCHNEST_LDAP_BIND_PASSWORD: 'service-secret',
  PATCHNEST_LDAP_USER_BASE_DN: 'ou=users,dc=example,dc=com',
  PATCHNEST_LDAP_ALLOWED_GROUP_DN: 'cn=patchnest-admins,ou=groups,dc=example,dc=com',
};

test('LDAP provider requires TLS, service credentials, and an explicit allowed group', () => {
  assert.equal(readLdapConfig({}), null);
  assert.throws(() => readLdapConfig({ PATCHNEST_LDAP_URL: 'ldap://directory.example.com' }), /STARTTLS/);
  assert.throws(() => readLdapConfig({ ...base, PATCHNEST_LDAP_ALLOWED_GROUP_DN: '' }), /ALLOWED_GROUP_DN/);
  assert.throws(() => readLdapConfig({ ...base, PATCHNEST_LDAP_URL: 'ldaps://directory.example.com/path' }), /only an ldap/);
  assert.throws(() => readLdapConfig({ ...base, PATCHNEST_LDAP_USER_ATTRIBUTE: 'uid)(|(uid=*' }), /attribute name/);

  const secure = readLdapConfig(base);
  assert.equal(secure?.url, base.PATCHNEST_LDAP_URL);
  assert.equal(secure?.startTLS, false);
  assert.equal(secure?.userAttribute, 'uid');
  assert.equal(secure?.groupMemberAttribute, 'member');

  const upgraded = readLdapConfig({ ...base, PATCHNEST_LDAP_URL: 'ldap://directory.example.com:389', PATCHNEST_LDAP_STARTTLS: '1' });
  assert.equal(upgraded?.startTLS, true);
});

test('LDAP username is escaped as a filter value', () => {
  assert.equal(ldapUserFilter('uid', 'alice'), '(uid=alice)');
  assert.equal(ldapUserFilter('uid', '*)(uid=*)'), '(uid=\\2a\\29\\28uid=\\2a\\29)');
  assert.throws(() => ldapUserFilter('uid)(|(uid=*', 'alice'), /Invalid LDAP user attribute/);
});
