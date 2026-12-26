# A separate site for the security audit, in AWS Mumbai

A WASA auditor scans the application, tries to break in and may damage or
delete what they find. That must not happen on `app.healthdoc.world`, which
holds real patient records. This page makes a second, temporary site for the
auditor with invented data only. It shares nothing with the live site: not the
hosting company, the network, a password or a key.

**It has not been created.** It costs about US$64 a month before GST
([README.md](README.md#size-and-cost)), billed by the hour, so delete it when the
certificate arrives.

A certificate covers the site that was tested. The live site moves to the same
setup only after the audit ([LIVE-MOVE.md](LIVE-MOVE.md)), so ask the auditor before
they start whether the certificate will then cover `app.healthdoc.world`.

## What is different from the live site

| | Live site | Audit site |
|---|---|---|
| Hosting | Railway | an AWS account in Mumbai |
| Address | `app.healthdoc.world` | `audit.healthdoc.world`, and `files-audit.healthdoc.world` for downloads |
| Data | real patients | invented only. **Never restore a live copy here** |
| Passwords and keys | the live ones | all new, made on the server |
| Two-factor sign-in | off until the owner turns it on | **on** |
| NHA (ABDM) credentials | set | **blank** |
| Version | each merge to `main` | one fixed version for the whole audit |

ABDM stays blank so that nothing the auditor does reaches NHA. The callback
addresses still answer, so they can be tested. NHA's own functional test does
not use this site.

## 1. The AWS account

Skip this if you have one.

1. Sign up at <https://aws.amazon.com> with the company's name, email and card.
   Choose the **paid plan**. The free plan closes the account after six months
   or when its credit is used up, whichever comes first.
   AWS [checks who you are](https://docs.aws.amazon.com/accounts/latest/reference/managing-accounts-india.html):
   have the company's PAN card or certificate of incorporation at hand, the name
   of a director, and a phone. The account is usually ready in minutes, but it
   can take a day.
2. As the root user, the email address of the sign-up:
   - turn on two-factor sign-in (*Security credentials → Assign MFA device*);
   - under *Account*, activate *IAM user and role access to Billing
     information*. Only the root user can;
   - in *IAM → Users*, make a user for yourself with console access and the
     policy `AdministratorAccess`.

   Sign in as that user from now on, turn on two-factor sign-in for it too, and
   keep the root user for emergencies.
3. In *Billing → Tax settings*, enter the company's GSTIN, so that the 18% GST
   can be claimed back.
4. In *Billing → Budgets*, make a monthly budget of US$100 with an email alert.
   AWS only warns, it never stops.
5. A self-funded startup can apply for
   [US$1,000 of credit](https://aws.amazon.com/startups/credits). AWS usually
   answers within two weeks.

## 2. Make the server

1. Download [server.yaml](server.yaml) from the `main` branch.
2. Open [CloudFormation in Mumbai](https://ap-south-1.console.aws.amazon.com/cloudformation/home?region=ap-south-1#/stacks/create)
   and choose *Upload a template file*.
3. Name the stack `healthdoc-audit`. Leave everything as it is, except:
   - *Email for certificate problems*: yours.
   - *AvailabilityZone*: any.
   - *Version*: the commit to be audited. `main` takes the newest one, which
     then stays until somebody runs `healthdoc release`.
4. On the next page add the tag `app` with the value `healthdoc-audit`. Once
   `app` is also activated under *Billing → Cost allocation tags*, which offers it
   about a day later, the bill can be split by it.
5. On the last page, confirm that it may create IAM resources, and submit. After
   about five minutes the *Outputs* tab shows `AddressForDns` and `Terminal`.

## 3. Point the two names at it

In Cloudflare, for `healthdoc.world`, add two records with the address from
`AddressForDns`, both **DNS only** (grey cloud):

| Type | Name | Content |
|---|---|---|
| A | `audit` | the address |
| A | `files-audit` | the address |

With the orange cloud the auditor would test Cloudflare instead of HealthDoc.

The server is meanwhile building HealthDoc, which takes about half an hour the
first time. To watch, open `Terminal` and run
`sudo tail -f /var/log/healthdoc-first-start.log`. It ends with `First start
finished.` If it stopped on an error, `sudo healthdoc release` carries on from
there.

## 4. Fill it

In the terminal:

```bash
sudo healthdoc fill-audit
```

This makes one account for each role, a second hospital with three accounts, a
password for each, and a day of invented patients. It refuses to run where any
other hospital exists. It ends by saying how to show the logins and how to
delete the list. Send them to the auditor over a private channel. Each account
sets up its own authenticator at the first sign-in.

## 5. Check it before handing it over

- <https://audit.healthdoc.world> opens without a certificate warning.
- <https://audit.healthdoc.world/auth/admin/> answers 403.
- Signing in as `dev.doctor` asks for an authenticator code.
- `audit2.doctor` cannot find a patient of the first hospital.
- A file that you upload can be opened again, from `files-audit.healthdoc.world`.
- `sudo healthdoc compose ps` shows no part as restarting.

## 6. Tell the auditor

- The address, that all data is invented, and that they may change or delete it.
- The accounts, and that `dev.*` and `audit2.*` belong to two hospitals that must
  never see each other's records.
- The server is in AWS Mumbai. AWS allows penetration tests on it without asking,
  but **no denial-of-service or flooding tests**
  ([AWS's rules](https://aws.amazon.com/security/penetration-testing/)).
- Too many requests from one address get HTTP 429. That is a control under test,
  not a fault. If their scanner needs a higher limit, raise it here only and
  put it back before they test the limit itself.
- `app.healthdoc.world` and `abdm.healthdoc.world` are out of scope for any
  active test.

If a test breaks the data, `sudo healthdoc restore` goes back to an earlier
copy. Make one right after step 4 with `sudo healthdoc backup`.

To put a fix online that the auditor asked for: `sudo healthdoc release <commit>`.
The certificate names one version, so nothing else may change during the audit.

While nobody is testing, for example before a retest, stop the server under
*EC2 → Instances → Instance state*. The disks, the address and the copies still
cost about US$12 a month. After *Start* the site comes back by itself.

## Afterwards

Save the report. Then delete the stack in CloudFormation and the two DNS
records. AWS keeps one last copy of the data disk: delete it under *EC2 →
Snapshots*, together with the daily copies there. After that the site costs
nothing.
