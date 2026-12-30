"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.AgentCoreGatewayStack = void 0;
const cdk = __importStar(require("aws-cdk-lib"));
const iam = __importStar(require("aws-cdk-lib/aws-iam"));
const lambda = __importStar(require("aws-cdk-lib/aws-lambda"));
const logs = __importStar(require("aws-cdk-lib/aws-logs"));
const cr = __importStar(require("aws-cdk-lib/custom-resources"));
const path = __importStar(require("path"));
const cdk_nag_1 = require("cdk-nag");
const observability_1 = require("./observability");
class AgentCoreGatewayStack extends cdk.Stack {
    constructor(scope, id, props) {
        super(scope, id, props);
        // ========================================
        // Retrieve AuthStack M2M client secret
        // ========================================
        const describeM2MClient = new cr.AwsCustomResource(this, 'DescribeM2MClient', {
            onCreate: {
                service: 'CognitoIdentityServiceProvider',
                action: 'describeUserPoolClient',
                parameters: {
                    UserPoolId: props.authUserPoolId,
                    ClientId: props.authM2mClientId,
                },
                physicalResourceId: cr.PhysicalResourceId.of('m2m-client-secret'),
            },
            policy: cr.AwsCustomResourcePolicy.fromStatements([
                new iam.PolicyStatement({
                    effect: iam.Effect.ALLOW,
                    actions: ['cognito-idp:DescribeUserPoolClient'],
                    resources: [props.authUserPoolArn],
                }),
            ]),
        });
        const m2mClientSecret = describeM2MClient.getResponseField('UserPoolClient.ClientSecret');
        // ========================================
        // Gateway Token Exchange Policy (managed policy, wildcard)
        // ========================================
        const tokenExchangePolicy = new iam.ManagedPolicy(this, 'GatewayTokenExchangePolicy', {
            statements: [
                new iam.PolicyStatement({
                    sid: 'AgentCoreIdentityTokenExchange',
                    effect: iam.Effect.ALLOW,
                    actions: [
                        'bedrock-agentcore:GetWorkloadAccessToken',
                        'bedrock-agentcore:GetResourceOauth2Token',
                    ],
                    resources: ['*'],
                }),
            ],
        });
        // ========================================
        // Gateway Service Role
        // ========================================
        const gatewayRole = new iam.Role(this, 'GatewayServiceRole', {
            description: 'Service role for CloudOps AgentCore Gateway',
            assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
            managedPolicies: [tokenExchangePolicy],
        });
        // ========================================
        // OAuth Provider (Lambda custom resource)
        // Uses AuthStack's Cognito for outbound auth to MCP runtimes
        // ========================================
        const oauthProviderFn = new lambda.Function(this, 'OAuthProviderFunction', {
            runtime: lambda.Runtime.PYTHON_3_14,
            handler: 'index.handler',
            timeout: cdk.Duration.minutes(2),
            code: lambda.Code.fromInline(`
import json
import logging
import os
import urllib.request
import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

def send_cfn_response(event, status, data=None, reason=None, physical_id=None):
    response_body = json.dumps({
        'Status': status,
        'Reason': reason or 'See CloudWatch Logs',
        'PhysicalResourceId': physical_id or event.get('PhysicalResourceId', event['RequestId']),
        'StackId': event['StackId'],
        'RequestId': event['RequestId'],
        'LogicalResourceId': event['LogicalResourceId'],
        'Data': data or {},
    })
    response_url = event['ResponseURL']
    if not response_url.startswith('https://'):
        raise ValueError(f'Invalid response URL scheme')
    req = urllib.request.Request(
        response_url,
        data=response_body.encode('utf-8'),
        headers={'Content-Type': ''},
        method='PUT',
    )
    urllib.request.urlopen(req)

def handler(event, context):
    logger.info('Request type: %s', event['RequestType'])
    request_type = event['RequestType']
    props = event['ResourceProperties']
    provider_name = props.get('ProviderName', '')
    region = props.get('Region') or os.environ.get('AWS_REGION')
    client = boto3.client('bedrock-agentcore-control', region_name=region)

    if request_type == 'Delete':
        try:
            client.delete_oauth2_credential_provider(name=provider_name)
            send_cfn_response(event, 'SUCCESS')
        except Exception:
            send_cfn_response(event, 'SUCCESS')
        return

    try:
        response = client.create_oauth2_credential_provider(
            name=provider_name,
            credentialProviderVendor='CustomOauth2',
            oauth2ProviderConfigInput={
                'customOauth2ProviderConfig': {
                    'oauthDiscovery': {
                        'discoveryUrl': props.get('DiscoveryUrl', ''),
                    },
                    'clientId': props.get('ClientId', ''),
                    'clientSecret': props.get('ClientSecret', ''),
                },
            },
        )
        provider_arn = response.get('credentialProviderArn', '')
        secret_arn = response.get('clientSecretArn', {}).get('secretArn', '')
        logger.info(f'Created provider: {provider_arn}')
        send_cfn_response(event, 'SUCCESS', data={
            'ProviderArn': provider_arn,
            'SecretArn': secret_arn,
        }, physical_id=provider_name)
    except Exception as e:
        logger.error(f'Create failed: {e}')
        send_cfn_response(event, 'FAILED', reason=str(e))
`),
        });
        // Wildcard resource is REQUIRED here and cannot be scoped further: these are
        // account-level control-plane actions on the AgentCore identity store. The
        // OAuth2 credential provider and token vault do not exist yet (this custom
        // resource CREATES them), so their ARNs are unknown at policy-definition
        // time, and AgentCore does not support resource-level scoping for the
        // Create*/Get* token-vault / credential-provider actions. The blast radius
        // is contained to the bedrock-agentcore identity APIs (no data-plane or IAM
        // actions), the function runs only as a CloudFormation custom resource, and
        // the related Secrets Manager grant below IS scoped to the
        // bedrock-agentcore-identity* secret prefix.
        oauthProviderFn.addToRolePolicy(new iam.PolicyStatement({
            sid: 'AgentCoreIdentityProviderManagement',
            effect: iam.Effect.ALLOW,
            actions: [
                'bedrock-agentcore:CreateOauth2CredentialProvider',
                'bedrock-agentcore:DeleteOauth2CredentialProvider',
                'bedrock-agentcore:GetOauth2CredentialProvider',
                'bedrock-agentcore:CreateTokenVault',
                'bedrock-agentcore:GetTokenVault',
            ],
            resources: ['*'],
        }));
        oauthProviderFn.addToRolePolicy(new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: [
                'secretsmanager:CreateSecret',
                'secretsmanager:DeleteSecret',
                'secretsmanager:PutSecretValue',
                'secretsmanager:TagResource',
            ],
            resources: [
                `arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity*`,
            ],
        }));
        const oauthProvider = new cdk.CustomResource(this, 'OAuthProvider', {
            serviceToken: oauthProviderFn.functionArn,
            properties: {
                ProviderName: `${this.stackName}-oauth-provider`,
                DiscoveryUrl: `https://cognito-idp.${this.region}.amazonaws.com/${props.authUserPoolId}/.well-known/openid-configuration`,
                ClientId: props.authM2mClientId,
                ClientSecret: m2mClientSecret,
                Region: this.region,
            },
        });
        const oauthProviderArn = oauthProvider.getAttString('ProviderArn');
        const oauthSecretArn = oauthProvider.getAttString('SecretArn');
        // ========================================
        // Default Policy on Gateway Role (scoped to OAuth provider resources)
        // ========================================
        gatewayRole.addToPolicy(new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: [
                'bedrock-agentcore:GetResourceOauth2Token',
                'bedrock-agentcore:GetWorkloadAccessToken',
                'secretsmanager:GetSecretValue',
                'secretsmanager:DescribeSecret',
            ],
            resources: [oauthProviderArn, oauthSecretArn],
        }));
        // ========================================
        // AgentCore Policy Engine (Lambda custom resource)
        //
        // The installed CDK alpha module (@aws-cdk/aws-bedrock-agentcore-alpha
        // 2.235.x) does NOT yet ship the Policy submodule (PolicyEngine / Policy /
        // PolicyStatement) — those constructs were added in a later alpha release.
        // There is also no first-class L1 for the engine/policies (only the
        // gateway-side `PolicyEngineConfiguration` exists). We therefore create the
        // engine and its Cedar policies via the `bedrock-agentcore-control` control
        // plane behind a CDK custom resource, mirroring the OAuthProvider pattern
        // above.
        //
        // Flow:
        //   1. PolicyEngine custom resource  -> create_policy_engine, wait ACTIVE,
        //      returns the engine ARN/ID.
        //   2. Gateway carries PolicyEngineConfiguration.Arn = engine ARN so the
        //      engine is associated with the gateway (Mode = ENFORCE).
        //   3. PolicyEnginePolicies custom resource -> create_policy for each Cedar
        //      statement. It depends on the gateway + all targets so the Cedar
        //      schema (generated from the targets' tool input schemas) exists when
        //      the policies are validated.
        // ========================================
        const policyEngineFn = new lambda.Function(this, 'PolicyEngineFunction', {
            runtime: lambda.Runtime.PYTHON_3_14,
            handler: 'index.handler',
            timeout: cdk.Duration.minutes(10),
            code: lambda.Code.fromInline(`
import json
import logging
import os
import re
import time
import urllib.request
import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(logging.INFO)


def _client_token(value):
    # clientToken must match ^[a-zA-Z0-9](-*[a-zA-Z0-9]){0,256}$ — no
    # underscores. Reduce to alphanumerics only (always valid) and cap length.
    token = re.sub(r'[^a-zA-Z0-9]', '', value)
    return token[:256] or 'token'


def send_cfn_response(event, status, data=None, reason=None, physical_id=None):
    response_body = json.dumps({
        'Status': status,
        'Reason': reason or 'See CloudWatch Logs',
        'PhysicalResourceId': physical_id or event.get('PhysicalResourceId', event['RequestId']),
        'StackId': event['StackId'],
        'RequestId': event['RequestId'],
        'LogicalResourceId': event['LogicalResourceId'],
        'Data': data or {},
    })
    response_url = event['ResponseURL']
    if not response_url.startswith('https://'):
        raise ValueError('Invalid response URL scheme')
    req = urllib.request.Request(
        response_url,
        data=response_body.encode('utf-8'),
        headers={'Content-Type': ''},
        method='PUT',
    )
    urllib.request.urlopen(req)


def _is_conflict(err):
    code = err.response.get('Error', {}).get('Code', '') if isinstance(err, ClientError) else ''
    return 'Conflict' in code or 'AlreadyExists' in code


def _find_engine_by_name(client, name):
    try:
        token = None
        while True:
            kwargs = {'nextToken': token} if token else {}
            resp = client.list_policy_engines(**kwargs)
            for item in resp.get('policyEngines', []) or resp.get('items', []):
                if item.get('name') == name:
                    return item
            token = resp.get('nextToken')
            if not token:
                break
    except Exception as ex:
        logger.warning(f'list_policy_engines failed: {ex}')
    return None


def _engine_id(item):
    return item.get('policyEngineId') or item.get('id')


def _wait_engine_active(client, engine_id, timeout_s=480):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        resp = client.get_policy_engine(policyEngineId=engine_id)
        status = resp.get('status')
        logger.info(f'engine {engine_id} status={status}')
        if status == 'ACTIVE':
            return resp
        if status and status.endswith('FAILED'):
            raise RuntimeError(f'engine {engine_id} {status}: {resp.get("statusReasons")}')
        time.sleep(5)
    raise TimeoutError(f'engine {engine_id} not ACTIVE within {timeout_s}s')


def _list_policy_ids(client, engine_id):
    ids = []
    token = None
    while True:
        kwargs = {'policyEngineId': engine_id}
        if token:
            kwargs['nextToken'] = token
        resp = client.list_policies(**kwargs)
        for item in resp.get('policies', []) or resp.get('items', []):
            pid = item.get('policyId') or item.get('id')
            if pid:
                ids.append(pid)
        token = resp.get('nextToken')
        if not token:
            break
    return ids


def _delete_policies(client, engine_id, timeout_s=120):
    # delete_policy is asynchronous, so issue deletes for every existing policy
    # and then WAIT until they are all actually gone. Recreating a policy with
    # the same name while a prior one is still DELETING raises a conflict.
    try:
        for pid in _list_policy_ids(client, engine_id):
            try:
                client.delete_policy(policyEngineId=engine_id, policyId=pid)
            except Exception as ex:
                logger.warning(f'delete_policy {pid} failed: {ex}')
    except Exception as ex:
        logger.warning(f'list_policies failed during delete: {ex}')
        return

    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            remaining = _list_policy_ids(client, engine_id)
        except Exception as ex:
            logger.warning(f'list_policies failed while waiting for delete: {ex}')
            return
        if not remaining:
            return
        logger.info(f'waiting for {len(remaining)} policies to finish deleting')
        time.sleep(4)
    logger.warning('timed out waiting for policy deletions to complete')


def handle_engine(event, client):
    props = event['ResourceProperties']
    name = props['EngineName']
    request_type = event['RequestType']

    if request_type == 'Delete':
        existing = _find_engine_by_name(client, name)
        if existing:
            eid = _engine_id(existing)
            _delete_policies(client, eid)
            try:
                client.delete_policy_engine(policyEngineId=eid)
            except Exception as ex:
                logger.warning(f'delete_policy_engine failed: {ex}')
        send_cfn_response(event, 'SUCCESS')
        return

    # Create / Update (engine name is immutable -> reuse if it already exists)
    # The clientToken is made unique per CloudFormation request (RequestId) so a
    # later stack recreation does not collide with the idempotency record of a
    # prior (now-deleted) engine, while still being stable across the SDK's own
    # retries within a single create call.
    engine_id = None
    try:
        resp = client.create_policy_engine(
            name=name,
            description=props.get('Description', 'CloudOps role-based tool authorization engine'),
            clientToken=_client_token(name + event.get('RequestId', '')),
        )
        engine_id = resp['policyEngineId']
    except ClientError as err:
        if _is_conflict(err):
            existing = _find_engine_by_name(client, name)
            if not existing:
                raise
            engine_id = _engine_id(existing)
        else:
            raise

    _wait_engine_active(client, engine_id)
    engine = client.get_policy_engine(policyEngineId=engine_id)
    send_cfn_response(event, 'SUCCESS', data={
        'PolicyEngineId': engine_id,
        'PolicyEngineArn': engine.get('policyEngineArn', ''),
    }, physical_id=engine_id)


def _wait_policy_active(client, engine_id, policy_id, timeout_s=180):
    # Policy creation is asynchronous: create_policy returns CREATING and the
    # Cedar analyzer validates the statement against the gateway's generated
    # schema afterwards. Poll until ACTIVE, and raise (failing the custom
    # resource) on CREATE_FAILED so a bad policy can never be silently accepted.
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        resp = client.get_policy(policyEngineId=engine_id, policyId=policy_id)
        status = resp.get('status')
        logger.info(f'policy {policy_id} status={status}')
        if status == 'ACTIVE':
            return
        if status and 'FAILED' in status:
            raise RuntimeError(
                f'policy {policy_id} {status}: {resp.get("statusReasons")}'
            )
        time.sleep(4)
    raise TimeoutError(f'policy {policy_id} not ACTIVE within {timeout_s}s')


def handle_policies(event, client):
    props = event['ResourceProperties']
    engine_id = props['PolicyEngineId']
    statements = props.get('Statements', [])
    validation_mode = props.get('ValidationMode', 'FAIL_ON_ANY_FINDINGS')
    request_type = event['RequestType']

    if request_type == 'Delete':
        _delete_policies(client, engine_id)
        send_cfn_response(event, 'SUCCESS')
        return

    # Reconcile: remove any existing policies first so Create AND Update both
    # converge to exactly the desired statement set (and clean up any prior
    # failed/probe policies) without name-conflict errors.
    _delete_policies(client, engine_id)

    created = []
    for stmt in statements:
        pname = stmt['Name']
        resp = client.create_policy(
            policyEngineId=engine_id,
            name=pname,
            description=stmt.get('Description', ''),
            validationMode=validation_mode,
            # enforcementMode is omitted: it is not present in the Lambda
            # runtime's bundled boto3 model for create_policy and defaults
            # to ACTIVE service-side (which is the enforcing behavior we
            # want; the gateway PolicyEngineConfiguration is also ENFORCE).
            definition={'cedar': {'statement': stmt['Statement']}},
            clientToken=_client_token(f"{engine_id}{pname}{event.get('RequestId', '')}"),
        )
        policy_id = resp.get('policyId', pname)
        # Block until the policy validates ACTIVE; raises on CREATE_FAILED.
        _wait_policy_active(client, engine_id, policy_id)
        created.append(policy_id)

    send_cfn_response(event, 'SUCCESS', data={
        'PolicyIds': ','.join(created),
    }, physical_id=f'{engine_id}-policies')


def handler(event, context):
    logger.info(f'Event: {json.dumps(event)}')
    props = event['ResourceProperties']
    operation = props.get('Operation', 'ENGINE')
    region = props.get('Region') or os.environ.get('AWS_REGION')
    client = boto3.client('bedrock-agentcore-control', region_name=region)
    try:
        if operation == 'ENGINE':
            handle_engine(event, client)
        elif operation == 'POLICIES':
            handle_policies(event, client)
        else:
            send_cfn_response(event, 'FAILED', reason=f'Unknown operation {operation}')
    except Exception as e:
        logger.error(f'{operation} failed: {e}')
        # On Delete we never want to block stack teardown.
        if event['RequestType'] == 'Delete':
            send_cfn_response(event, 'SUCCESS')
        else:
            send_cfn_response(event, 'FAILED', reason=str(e))
`),
        });
        // Wildcard resource is REQUIRED and cannot be scoped at policy-definition
        // time: this custom resource CREATES the policy engine and its policies, so
        // their ARNs do not exist yet, and the List* actions are account-level by
        // definition (they enumerate all engines/policies and accept no resource
        // constraint). The gateway-targeting actions (InvokeGateway/GetGateway/
        // List/GetGatewayTarget) are used at create time to validate each Cedar
        // policy against the live gateway tool schema. The blast radius is limited
        // to the bedrock-agentcore Policy/Gateway control plane, and the function
        // runs only as a CloudFormation custom resource during stack deploy/delete.
        // (The gateway *service* role's AuthorizeAction grant IS scoped to the
        // specific policy-engine and gateway ARNs — see PolicyEngineAuthorization.)
        policyEngineFn.addToRolePolicy(new iam.PolicyStatement({
            sid: 'AgentCorePolicyEngineManagement',
            effect: iam.Effect.ALLOW,
            actions: [
                'bedrock-agentcore:CreatePolicyEngine',
                'bedrock-agentcore:DeletePolicyEngine',
                'bedrock-agentcore:GetPolicyEngine',
                'bedrock-agentcore:ListPolicyEngines',
                'bedrock-agentcore:CreatePolicy',
                'bedrock-agentcore:DeletePolicy',
                'bedrock-agentcore:GetPolicy',
                'bedrock-agentcore:ListPolicies',
                // CreatePolicy binds/validates each Cedar policy against the target
                // Gateway's tools, which requires reading the gateway and its targets,
                // managing the gateway's resource-scoped policy, and invoking the
                // gateway to validate the actions referenced by the policy.
                'bedrock-agentcore:ManageResourceScopedPolicy',
                'bedrock-agentcore:InvokeGateway',
                'bedrock-agentcore:GetGateway',
                'bedrock-agentcore:ListGatewayTargets',
                'bedrock-agentcore:GetGatewayTarget',
            ],
            resources: ['*'],
        }));
        // AgentCore Policy resource names (engine + policies) must match
        // ^[A-Za-z][A-Za-z0-9_]*$ — letters/digits/underscores only, starting with
        // a letter. Sanitize the stack name (which may contain hyphens) to a valid
        // prefix so the CreatePolicyEngine/CreatePolicy calls validate.
        const policyNamePrefix = `${this.stackName}`.replace(/[^A-Za-z0-9_]/g, '_');
        const policyEngine = new cdk.CustomResource(this, 'PolicyEngine', {
            serviceToken: policyEngineFn.functionArn,
            properties: {
                Operation: 'ENGINE',
                EngineName: `${policyNamePrefix}_policy_engine`,
                Description: 'CloudOps role-based tool authorization (Cedar) for the gateway',
                Region: this.region,
            },
        });
        const policyEngineArn = policyEngine.getAttString('PolicyEngineArn');
        const policyEngineId = policyEngine.getAttString('PolicyEngineId');
        // Gateway Execution Role permissions for Policy in AgentCore. Per the
        // AgentCore "Gateway and Policy IAM Permissions" guide, the execution role
        // requires exactly:
        //   * GetPolicyEngine on the policy-engine, and
        //   * AuthorizeAction + PartiallyAuthorizeActions on BOTH the policy-engine
        //     and the gateway.
        // Without these the Gateway cannot evaluate Cedar policies (attaching a
        // Policy Engine fails, and all tool invocations default-deny).
        // The gateway ARN is generated at create time (referencing this.gatewayArn
        // here would be circular), so the gateway resource is scoped to this
        // account/region's gateway namespace.
        const gatewayResourceWildcard = `arn:aws:bedrock-agentcore:${this.region}:${this.account}:gateway/*`;
        gatewayRole.addToPolicy(new iam.PolicyStatement({
            sid: 'PolicyEngineConfiguration',
            effect: iam.Effect.ALLOW,
            actions: ['bedrock-agentcore:GetPolicyEngine'],
            resources: [policyEngineArn],
        }));
        gatewayRole.addToPolicy(new iam.PolicyStatement({
            sid: 'PolicyEngineAuthorization',
            effect: iam.Effect.ALLOW,
            actions: [
                'bedrock-agentcore:AuthorizeAction',
                'bedrock-agentcore:PartiallyAuthorizeActions',
            ],
            resources: [policyEngineArn, gatewayResourceWildcard],
        }));
        // ========================================
        // Deny-audit REQUEST interceptor (Lambda)
        //
        // Emits exactly one structured CloudWatch record on a deny Tool_Invocation
        // (JWT `sub`, requested Tool_Category, `deny`, timestamp) — never the token
        // or tool args/results (Req 8.3). It is AUDIT-ONLY: it re-derives the
        // decision with the same authoritative role->category model and ALWAYS
        // forwards the request unchanged, so the Cedar Policy engine above remains
        // the authoritative authorizer. Any audit failure is swallowed inside the
        // handler and the request is still forwarded unchanged, so an audit failure
        // can never suppress the authorization error returned to the caller
        // (Req 8.4).
        //
        // Verified against the AgentCore docs:
        //   * `AWS::BedrockAgentCore::Gateway` exposes `InterceptorConfigurations`
        //     (array, 1–2). Each entry has `InterceptionPoints` (REQUEST/RESPONSE),
        //     `Interceptor.Lambda.Arn`, and `InputConfiguration.PassRequestHeaders`.
        //   * The JWT `sub`/`role` are only available to the interceptor via the
        //     `Authorization` header, delivered only when `PassRequestHeaders` is
        //     true. The Gateway verifies the JWT before invoking the interceptor;
        //     the handler decodes (does not verify) it solely to read `sub`/`role`
        //     and never logs the token.
        //   * Native service spans complement, but do not duplicate, the canonical
        //     four-field deny-audit record. Do not enable payload-bearing application logs.
        // See cdk/lambda/deny-audit-interceptor/README.md for the full research log.
        // ========================================
        // Dedicated log group so the structured deny-audit records have an explicit,
        // retained CloudWatch destination (rather than relying on the implicit
        // Lambda log group).
        const denyAuditLogGroup = new logs.LogGroup(this, 'DenyAuditInterceptorLogGroup', {
            retention: logs.RetentionDays.ONE_YEAR,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const denyAuditInterceptorFn = new lambda.Function(this, 'DenyAuditInterceptorFunction', {
            runtime: lambda.Runtime.PYTHON_3_12,
            handler: 'handler.handler',
            code: lambda.Code.fromAsset(path.join(__dirname, '../lambda/deny-audit-interceptor')),
            description: 'Deny-audit REQUEST interceptor for the CloudOps Gateway (structured deny records).',
            memorySize: 128,
            timeout: cdk.Duration.seconds(10),
            logGroup: denyAuditLogGroup,
        });
        // The Gateway service role invokes the interceptor. Scope the grant to this
        // function only (interceptor security best practice — never a wildcard).
        denyAuditInterceptorFn.grantInvoke(gatewayRole);
        // ========================================
        // Discovery-filter RESPONSE interceptor (Lambda)
        //
        // Filters the `tools/list` Discovery_Response down to the caller's allowed
        // categories before the Gateway returns it, so a NonAdmin user cannot
        // enumerate the names/descriptions/input schemas of tools they cannot
        // invoke. It is a DISTINCT, independently reasoned interceptor from the
        // deny-audit REQUEST interceptor above: it transforms only `tools/list`
        // responses, never audits or enforces invocation, reuses the authoritative
        // role->category model (vendored byte-for-byte), and fails closed (returns
        // an empty tool list) on any error — never the unfiltered catalog. It
        // decodes (does not verify) the already-verified Authorization JWT solely
        // to read `sub`/`role` and never logs the token.
        // ========================================
        // Dedicated, retained log group — mirrors DenyAuditInterceptorLogGroup.
        const discoveryFilterLogGroup = new logs.LogGroup(this, 'DiscoveryFilterInterceptorLogGroup', {
            retention: logs.RetentionDays.ONE_YEAR,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const discoveryFilterInterceptorFn = new lambda.Function(this, 'DiscoveryFilterInterceptorFunction', {
            runtime: lambda.Runtime.PYTHON_3_12,
            handler: 'handler.handler',
            code: lambda.Code.fromAsset(path.join(__dirname, '../lambda/discovery-filter-interceptor')),
            description: 'Role-filtered tool discovery RESPONSE interceptor for the CloudOps Gateway.',
            memorySize: 128,
            timeout: cdk.Duration.seconds(10),
            logGroup: discoveryFilterLogGroup,
        });
        // The Gateway service role invokes the interceptor. Scope the grant to this
        // function only (interceptor security best practice — never a wildcard).
        discoveryFilterInterceptorFn.grantInvoke(gatewayRole);
        // ========================================
        // Gateway (CUSTOM_JWT auth — verifies per-user Cognito tokens so the
        // role claim reaches AgentCore Policy for fine-grained authorization)
        // ========================================
        const gateway = new cdk.CfnResource(this, 'McpGateway', {
            type: 'AWS::BedrockAgentCore::Gateway',
            properties: {
                Name: 'cloudops-gateway',
                Description: 'CloudOps Gateway for billing and pricing MCP tools (JWT auth)',
                ProtocolType: 'MCP',
                AuthorizerType: 'CUSTOM_JWT',
                AuthorizerConfiguration: {
                    CustomJWTAuthorizer: {
                        DiscoveryUrl: `https://cognito-idp.${this.region}.amazonaws.com/${props.authUserPoolId}/.well-known/openid-configuration`,
                        // The FrontEnd forwards the Cognito ACCESS token, which carries
                        // `client_id` (not an `aud` claim — only ID tokens have `aud`).
                        // The JWT authorizer must therefore match on AllowedClients
                        // (client_id) rather than AllowedAudience, or validation 403s.
                        AllowedClients: [props.authUserPoolClientId],
                    },
                },
                ProtocolConfiguration: {
                    Mcp: {
                        Instructions: 'CloudOps gateway for billing, pricing, CloudWatch, CloudTrail, and inventory MCP tools',
                        SearchType: 'SEMANTIC',
                        SupportedVersions: ['2025-03-26'],
                    },
                },
                // Associate the Cedar policy engine. ENFORCE makes the engine deny
                // disallowed tool discovery/invocation; LOG_ONLY would only trace.
                PolicyEngineConfiguration: {
                    Arn: policyEngineArn,
                    Mode: 'ENFORCE',
                },
                // Register the deny-audit REQUEST interceptor. PassRequestHeaders=true
                // is required so the interceptor can read the (already-verified)
                // Authorization header to recover the JWT `sub`/`role` for the audit
                // record; the handler never logs the token. The interceptor is
                // audit-only and forwards every request unchanged.
                InterceptorConfigurations: [
                    {
                        InterceptionPoints: ['REQUEST'],
                        Interceptor: {
                            Lambda: {
                                Arn: denyAuditInterceptorFn.functionArn,
                            },
                        },
                        InputConfiguration: {
                            PassRequestHeaders: true,
                        },
                    },
                    // Register the discovery-filter RESPONSE interceptor.
                    // PassRequestHeaders=true so it can read the (already-verified)
                    // Authorization header to recover the JWT `role` for filtering;
                    // the handler never logs the token. It transforms only `tools/list`
                    // discovery responses and fails closed to an empty tool list.
                    {
                        InterceptionPoints: ['RESPONSE'],
                        Interceptor: {
                            Lambda: {
                                Arn: discoveryFilterInterceptorFn.functionArn,
                            },
                        },
                        InputConfiguration: {
                            PassRequestHeaders: true,
                        },
                    },
                ],
                RoleArn: gatewayRole.roleArn,
            },
        });
        gateway.node.addDependency(denyAuditInterceptorFn);
        gateway.node.addDependency(discoveryFilterInterceptorFn);
        gateway.node.addDependency(oauthProvider);
        gateway.node.addDependency(policyEngine);
        // The Gateway calls GetPolicyEngine using its service role at create time,
        // so the role's inline policy (which grants bedrock-agentcore:GetPolicyEngine
        // and the OAuth/token-exchange permissions) MUST be attached before the
        // Gateway is created. Without this dependency CloudFormation may create the
        // Gateway concurrently with the role policy, causing an access-denied error.
        gateway.node.addDependency(gatewayRole);
        this.gatewayArn = gateway.getAtt('GatewayArn').toString();
        const gatewayId = gateway.getAtt('GatewayIdentifier').toString();
        this.gatewayUrl = gateway.getAtt('GatewayUrl').toString();
        const tracedResources = {
            Gateway: this.gatewayArn,
            GatewayIdentity: (0, observability_1.workloadIdentityArn)(this, this.gatewayArn),
            OAuthProvider: oauthProviderArn,
        };
        for (const [name, arn] of Object.entries({
            Billing: props.billingMcpRuntimeArn,
            Pricing: props.pricingMcpRuntimeArn,
            CloudWatch: props.cloudwatchMcpRuntimeArn,
            CloudTrail: props.cloudtrailMcpRuntimeArn,
            Inventory: props.inventoryMcpRuntimeArn,
        })) {
            tracedResources[name] = arn;
            tracedResources[`${name}Identity`] = (0, observability_1.workloadIdentityArn)(this, arn);
        }
        (0, observability_1.addTracing)(this, tracedResources);
        // ========================================
        // Gateway Targets (MCP Server endpoints)
        // ========================================
        const billingTarget = new cdk.CfnResource(this, 'BillingMcpTarget', {
            type: 'AWS::BedrockAgentCore::GatewayTarget',
            properties: {
                GatewayIdentifier: gatewayId,
                Name: 'billingMcp',
                Description: 'AWS Labs Billing MCP Server on AgentCore Runtime',
                TargetConfiguration: {
                    Mcp: { McpServer: { Endpoint: props.billingMcpRuntimeEndpoint } },
                },
                CredentialProviderConfigurations: [{
                        CredentialProviderType: 'OAUTH',
                        CredentialProvider: {
                            OauthCredentialProvider: {
                                ProviderArn: oauthProviderArn,
                                Scopes: ['mcp-runtime-server/invoke'],
                            },
                        },
                    }],
            },
        });
        billingTarget.node.addDependency(gateway);
        const pricingTarget = new cdk.CfnResource(this, 'PricingMcpTarget', {
            type: 'AWS::BedrockAgentCore::GatewayTarget',
            properties: {
                GatewayIdentifier: gatewayId,
                Name: 'pricingMcp',
                Description: 'AWS Labs Pricing MCP Server on AgentCore Runtime',
                TargetConfiguration: {
                    Mcp: { McpServer: { Endpoint: props.pricingMcpRuntimeEndpoint } },
                },
                CredentialProviderConfigurations: [{
                        CredentialProviderType: 'OAUTH',
                        CredentialProvider: {
                            OauthCredentialProvider: {
                                ProviderArn: oauthProviderArn,
                                Scopes: ['mcp-runtime-server/invoke'],
                            },
                        },
                    }],
            },
        });
        pricingTarget.node.addDependency(gateway);
        const cloudwatchMcpTarget = new cdk.CfnResource(this, 'CloudWatchMcpTarget', {
            type: 'AWS::BedrockAgentCore::GatewayTarget',
            properties: {
                GatewayIdentifier: gatewayId,
                Name: 'cloudwatchMcp',
                Description: 'AWS Labs CloudWatch MCP Server on AgentCore Runtime',
                TargetConfiguration: {
                    Mcp: { McpServer: { Endpoint: props.cloudwatchMcpRuntimeEndpoint } },
                },
                CredentialProviderConfigurations: [{
                        CredentialProviderType: 'OAUTH',
                        CredentialProvider: {
                            OauthCredentialProvider: {
                                ProviderArn: oauthProviderArn,
                                Scopes: ['mcp-runtime-server/invoke'],
                            },
                        },
                    }],
            },
        });
        cloudwatchMcpTarget.node.addDependency(gateway);
        const cloudtrailMcpTarget = new cdk.CfnResource(this, 'CloudTrailMcpTarget', {
            type: 'AWS::BedrockAgentCore::GatewayTarget',
            properties: {
                GatewayIdentifier: gatewayId,
                Name: 'cloudtrailMcp',
                Description: 'AWS Labs CloudTrail MCP Server on AgentCore Runtime',
                TargetConfiguration: {
                    Mcp: { McpServer: { Endpoint: props.cloudtrailMcpRuntimeEndpoint } },
                },
                CredentialProviderConfigurations: [{
                        CredentialProviderType: 'OAUTH',
                        CredentialProvider: {
                            OauthCredentialProvider: {
                                ProviderArn: oauthProviderArn,
                                Scopes: ['mcp-runtime-server/invoke'],
                            },
                        },
                    }],
            },
        });
        cloudtrailMcpTarget.node.addDependency(gateway);
        const inventoryMcpTarget = new cdk.CfnResource(this, 'InventoryMcpTarget', {
            type: 'AWS::BedrockAgentCore::GatewayTarget',
            properties: {
                GatewayIdentifier: gatewayId,
                Name: 'inventoryMcp',
                Description: 'Inventory MCP Server on AgentCore Runtime',
                TargetConfiguration: {
                    Mcp: { McpServer: { Endpoint: props.inventoryMcpRuntimeEndpoint } },
                },
                CredentialProviderConfigurations: [{
                        CredentialProviderType: 'OAUTH',
                        CredentialProvider: {
                            OauthCredentialProvider: {
                                ProviderArn: oauthProviderArn,
                                Scopes: ['mcp-runtime-server/invoke'],
                            },
                        },
                    }],
            },
        });
        inventoryMcpTarget.node.addDependency(gateway);
        // ========================================
        // Cedar policies (role -> tool-category mapping)
        //
        // Authoritative role->category model implemented as two `permit` statements
        // (Cedar is deny-by-default; forbid overrides permit):
        //   * billing + pricing  -> permitted for every authenticated user.
        //   * cloudwatch + cloudtrail + inventory -> permitted only when the
        //     verified JWT `role` claim (stored as a principal tag) == "admin".
        //   * everything else (incl. newly added categories) -> denied by default.
        //
        // Category -> tool grouping. At the gateway each tool action is
        // `AgentCore::Action::"<targetName>___<toolName>"` (see the AgentCore
        // authorization-flow docs). A category therefore corresponds to a target
        // tool-name prefix:
        //   billing -> billingMcp___, pricing -> pricingMcp___,
        //   cloudwatch -> cloudwatchMcp___, cloudtrail -> cloudtrailMcp___,
        //   inventory -> inventoryMcp___.
        //
        // ASSUMPTION (must be validated against the live AgentCore Cedar schema,
        // covered by the integration tests in task 9): the grouping is expressed
        // here via `action.tool_category == "<category>"`, matching the design
        // document's policy set. The concrete Cedar schema generated from the
        // gateway's tools may instead require enumerating the per-tool action
        // identifiers or matching the `<targetName>___` prefix directly. If the
        // live schema does not expose a `tool_category` action attribute, switch
        // these statements to `action in [AgentCore::Action::"billingMcp___...", …]`
        // (enumerated) or the schema's documented category attribute. The
        // role->category SEMANTICS above are the invariant; only the action-match
        // expression is provisional. Validation runs in FAIL_ON_ANY_FINDINGS so a
        // malformed policy fails the deployment loudly instead of being silently
        // accepted.
        // ========================================
        const gatewayArnRef = this.gatewayArn;
        // AgentCore generates a Cedar action GROUP per gateway target, named by the
        // target name (e.g. AgentCore::Action::"billingMcp"). Each tool action
        // (<target>___<tool>) is a member of its target's group, so we can scope a
        // policy to an entire category by referencing the target name we already
        // know from CDK — no per-tool enumeration or runtime discovery required.
        // There is no `tool_category` attribute; the prior design assumption was
        // wrong and is corrected here.
        //
        // Pure-permit model over the five target groups (Cedar is deny-by-default,
        // forbid-overrides-permit):
        //   * billing + pricing  -> permitted for every authenticated user;
        //   * cloudwatch + cloudtrail + inventory -> permitted only when the
        //     verified JWT `role` claim (a principal tag) == "admin";
        //   * everything else (incl. any future target added later) -> denied by
        //     default for non-admins, satisfying the default-deny requirement.
        // The semantic-search / tools-list meta-operations are NOT Policy-governed
        // targets, so this model does not affect tool discovery.
        const allUsersCedar = [
            'permit(',
            '  principal is AgentCore::OAuthUser,',
            '  action in [AgentCore::Action::"billingMcp", AgentCore::Action::"pricingMcp"],',
            `  resource == AgentCore::Gateway::"${gatewayArnRef}"`,
            ') when {',
            '  principal.hasTag("role")',
            '};',
        ].join('\n');
        const adminOnlyCedar = [
            'permit(',
            '  principal is AgentCore::OAuthUser,',
            '  action in [AgentCore::Action::"cloudwatchMcp", AgentCore::Action::"cloudtrailMcp", AgentCore::Action::"inventoryMcp"],',
            `  resource == AgentCore::Gateway::"${gatewayArnRef}"`,
            ') when {',
            '  principal.hasTag("role") &&',
            '  principal.getTag("role") == "admin"',
            '};',
        ].join('\n');
        const policyEnginePolicies = new cdk.CustomResource(this, 'PolicyEnginePolicies', {
            serviceToken: policyEngineFn.functionArn,
            properties: {
                Operation: 'POLICIES',
                PolicyEngineId: policyEngineId,
                // Validate strictly against the gateway's generated Cedar schema so a
                // malformed policy fails the deployment loudly instead of landing in a
                // silent async CREATE_FAILED state. The custom-resource Lambda polls
                // each policy to ACTIVE and fails if validation does not pass.
                ValidationMode: 'FAIL_ON_ANY_FINDINGS',
                Region: this.region,
                Statements: [
                    {
                        // Policy names must match ^[A-Za-z][A-Za-z0-9_]*$ (no hyphens).
                        Name: 'allow_billing_pricing_all_users',
                        Description: 'Permit billing and pricing tools for every authenticated user.',
                        Statement: allUsersCedar,
                    },
                    {
                        Name: 'allow_ops_categories_admin_only',
                        Description: 'Permit cloudwatch, cloudtrail, and inventory tools only for role == admin.',
                        Statement: adminOnlyCedar,
                    },
                ],
            },
        });
        // Policies are validated against the Cedar schema generated from the
        // gateway's tools, so they must be created after the gateway and every
        // target exist.
        policyEnginePolicies.node.addDependency(gateway);
        policyEnginePolicies.node.addDependency(billingTarget);
        policyEnginePolicies.node.addDependency(pricingTarget);
        policyEnginePolicies.node.addDependency(cloudwatchMcpTarget);
        policyEnginePolicies.node.addDependency(cloudtrailMcpTarget);
        policyEnginePolicies.node.addDependency(inventoryMcpTarget);
        // ========================================
        // Outputs
        // ========================================
        new cdk.CfnOutput(this, 'GatewayArn', {
            value: this.gatewayArn,
            description: 'AgentCore Gateway ARN',
            exportName: `${this.stackName}-GatewayArn`,
        });
        new cdk.CfnOutput(this, 'GatewayUrl', {
            value: this.gatewayUrl,
            description: 'AgentCore Gateway URL',
            exportName: `${this.stackName}-GatewayUrl`,
        });
        new cdk.CfnOutput(this, 'PolicyEngineArn', {
            value: policyEngineArn,
            description: 'AgentCore Policy Engine ARN (Cedar role-based tool authorization)',
            exportName: `${this.stackName}-PolicyEngineArn`,
        });
        // ========================================
        // CDK-Nag Suppressions
        // ========================================
        cdk_nag_1.NagSuppressions.addResourceSuppressions(gatewayRole, [
            { id: 'AwsSolutions-IAM5', reason: 'Wildcard for AgentCore Identity token exchange and OAuth provider management.' },
        ], true);
        cdk_nag_1.NagSuppressions.addResourceSuppressions(oauthProviderFn, [
            { id: 'AwsSolutions-IAM5', reason: 'Wildcard required for AgentCore Identity token vault creation and bedrock-agentcore-identity secrets namespace.' },
        ], true);
        cdk_nag_1.NagSuppressions.addResourceSuppressions(policyEngineFn, [
            { id: 'AwsSolutions-IAM5', reason: 'Wildcard required for AgentCore Policy engine/policy management (CreatePolicyEngine/CreatePolicy operate on resources created at deploy time).' },
        ], true);
        cdk_nag_1.NagSuppressions.addStackSuppressions(this, [
            { id: 'AwsSolutions-IAM4', reason: 'AWSLambdaBasicExecutionRole is AWS best practice.', appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'] },
            { id: 'AwsSolutions-IAM5', reason: 'Wildcard for AgentCore Identity token exchange, OAuth credential provider management.', appliesTo: ['Resource::*'] },
            { id: 'AwsSolutions-L1', reason: 'Lambda runtime version managed by CDK.' },
        ]);
    }
}
exports.AgentCoreGatewayStack = AgentCoreGatewayStack;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiZ2F0ZXdheS1zdGFjay5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbImdhdGV3YXktc3RhY2sudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBQUEsaURBQW1DO0FBQ25DLHlEQUEyQztBQUMzQywrREFBaUQ7QUFDakQsMkRBQTZDO0FBQzdDLGlFQUFtRDtBQUVuRCwyQ0FBNkI7QUFDN0IscUNBQTBDO0FBQzFDLG1EQUFrRTtBQXNCbEUsTUFBYSxxQkFBc0IsU0FBUSxHQUFHLENBQUMsS0FBSztJQUlsRCxZQUFZLEtBQWdCLEVBQUUsRUFBVSxFQUFFLEtBQWlDO1FBQ3pFLEtBQUssQ0FBQyxLQUFLLEVBQUUsRUFBRSxFQUFFLEtBQUssQ0FBQyxDQUFDO1FBRXhCLDJDQUEyQztRQUMzQyx1Q0FBdUM7UUFDdkMsMkNBQTJDO1FBRTNDLE1BQU0saUJBQWlCLEdBQUcsSUFBSSxFQUFFLENBQUMsaUJBQWlCLENBQUMsSUFBSSxFQUFFLG1CQUFtQixFQUFFO1lBQzVFLFFBQVEsRUFBRTtnQkFDUixPQUFPLEVBQUUsZ0NBQWdDO2dCQUN6QyxNQUFNLEVBQUUsd0JBQXdCO2dCQUNoQyxVQUFVLEVBQUU7b0JBQ1YsVUFBVSxFQUFFLEtBQUssQ0FBQyxjQUFjO29CQUNoQyxRQUFRLEVBQUUsS0FBSyxDQUFDLGVBQWU7aUJBQ2hDO2dCQUNELGtCQUFrQixFQUFFLEVBQUUsQ0FBQyxrQkFBa0IsQ0FBQyxFQUFFLENBQUMsbUJBQW1CLENBQUM7YUFDbEU7WUFDRCxNQUFNLEVBQUUsRUFBRSxDQUFDLHVCQUF1QixDQUFDLGNBQWMsQ0FBQztnQkFDaEQsSUFBSSxHQUFHLENBQUMsZUFBZSxDQUFDO29CQUN0QixNQUFNLEVBQUUsR0FBRyxDQUFDLE1BQU0sQ0FBQyxLQUFLO29CQUN4QixPQUFPLEVBQUUsQ0FBQyxvQ0FBb0MsQ0FBQztvQkFDL0MsU0FBUyxFQUFFLENBQUMsS0FBSyxDQUFDLGVBQWUsQ0FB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LENBQUMsQ0FBQztRQUVULHlCQUFlLENBQUMsb0JBQW9CLENBQUMsSUFBSSxFQUFFO1lBQ3pDLEVBQUUsRUFBRSxFQUFFLG1CQUFtQixFQUFFLE1BQU0sRUFBRSxtREFBbUQsRUFBRSxTQUFTLEVBQUUsQ0FBQyx1RkFBdUYsQ0FBQyxFQUFFO1lBQzlMLEVBQUUsRUFBRSxFQUFFLG1CQUFtQixFQUFFLE1BQU0sRUFBRSx1RkFBdUYsRUFBRSxTQUFTLEVBQUUsQ0FBQyxhQUFhLENBQUMsRUFBRTtZQUN4SixFQUFFLEVBQUUsRUFBRSxpQkFBaUIsRUFBRSxNQUFNLEVBQUUsd0NBQXdDLEVBQUU7U0FDNUUsQ0FBQyxDQUFDO0lBQ0wsQ0FBQztDQUNGO0FBOWdDRCxzREE4Z0NDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0ICogYXMgY2RrIGZyb20gJ2F3cy1jZGstbGliJztcbmltcG9ydCAqIGFzIGlhbSBmcm9tICdhd3MtY2RrLWxpYi9hd3MtaWFtJztcbmltcG9ydCAqIGFzIGxhbWJkYSBmcm9tICdhd3MtY2RrLWxpYi9hd3MtbGFtYmRhJztcbmltcG9ydCAqIGFzIGxvZ3MgZnJvbSAnYXdzLWNkay1saWIvYXdzLWxvZ3MnO1xuaW1wb3J0ICogYXMgY3IgZnJvbSAnYXdzLWNkay1saWIvY3VzdG9tLXJlc291cmNlcyc7XG5pbXBvcnQgeyBDb25zdHJ1Y3QgfSBmcm9tICdjb25zdHJ1Y3RzJztcbmltcG9ydCAqIGFzIHBhdGggZnJvbSAncGF0aCc7XG5pbXBvcnQgeyBOYWdTdXBwcmVzc2lvbnMgfSBmcm9tICdjZGstbmFnJztcbmltcG9ydCB7IGFkZFRyYWNpbmcsIHdvcmtsb2FkSWRlbnRpdHlBcm4gfSBmcm9tICcuL29ic2VydmFiaWxpdHknO1xuXG5leHBvcnQgaW50ZXJmYWNlIEFnZW50Q29yZUdhdGV3YXlTdGFja1Byb3BzIGV4dGVuZHMgY2RrLlN0YWNrUHJvcHMge1xuICAvLyBNQ1AgUnVudGltZSBlbmRwb2ludHMgZnJvbSBNQ1BSdW50aW1lU3RhY2tcbiAgYmlsbGluZ01jcFJ1bnRpbWVBcm46IHN0cmluZztcbiAgYmlsbGluZ01jcFJ1bnRpbWVFbmRwb2ludDogc3RyaW5nO1xuICBwcmljaW5nTWNwUnVudGltZUFybjogc3RyaW5nO1xuICBwcmljaW5nTWNwUnVudGltZUVuZHBvaW50OiBzdHJpbmc7XG4gIGNsb3Vkd2F0Y2hNY3BSdW50aW1lQXJuOiBzdHJpbmc7XG4gIGNsb3Vkd2F0Y2hNY3BSdW50aW1lRW5kcG9pbnQ6IHN0cmluZztcbiAgY2xvdWR0cmFpbE1jcFJ1bnRpbWVBcm46IHN0cmluZztcbiAgY2xvdWR0cmFpbE1jcFJ1bnRpbWVFbmRwb2ludDogc3RyaW5nO1xuICBpbnZlbnRvcnlNY3BSdW50aW1lQXJuOiBzdHJpbmc7XG4gIGludmVudG9yeU1jcFJ1bnRpbWVFbmRwb2ludDogc3RyaW5nO1xuICAvLyBBdXRoU3RhY2sgQ29nbml0byAtIHVzZWQgZm9yIE9BdXRoIHByb3ZpZGVyIChvdXRib3VuZCBhdXRoIHRvIHJ1bnRpbWVzKVxuICBhdXRoVXNlclBvb2xJZDogc3RyaW5nO1xuICBhdXRoVXNlclBvb2xBcm46IHN0cmluZztcbiAgYXV0aE0ybUNsaWVudElkOiBzdHJpbmc7XG4gIC8vIEZyb250RW5kIFVzZXIgUG9vbCBjbGllbnQgSUQgLSBhbGxvd2VkIGF1ZGllbmNlIGZvciBpbmJvdW5kIENVU1RPTV9KV1QgYXV0aG9yaXphdGlvblxuICBhdXRoVXNlclBvb2xDbGllbnRJZDogc3RyaW5nO1xufVxuXG5leHBvcnQgY2xhc3MgQWdlbnRDb3JlR2F0ZXdheVN0YWNrIGV4dGVuZHMgY2RrLlN0YWNrIHtcbiAgcHVibGljIHJlYWRvbmx5IGdhdGV3YXlBcm46IHN0cmluZztcbiAgcHVibGljIHJlYWRvbmx5IGdhdGV3YXlVcmw6IHN0cmluZztcblxuICBjb25zdHJ1Y3RvcihzY29wZTogQ29uc3RydWN0LCBpZDogc3RyaW5nLCBwcm9wczogQWdlbnRDb3JlR2F0ZXdheVN0YWNrUHJvcHMpIHtcbiAgICBzdXBlcihzY29wZSwgaWQsIHByb3BzKTtcblxuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbiAgICAvLyBSZXRyaWV2ZSBBdXRoU3RhY2sgTTJNIGNsaWVudCBzZWNyZXRcbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5cbiAgICBjb25zdCBkZXNjcmliZU0yTUNsaWVudCA9IG5ldyBjci5Bd3NDdXN0b21SZXNvdXJjZSh0aGlzLCAnRGVzY3JpYmVNMk1DbGllbnQnLCB7XG4gICAgICBvbkNyZWF0ZToge1xuICAgICAgICBzZXJ2aWNlOiAnQ29nbml0b0lkZW50aXR5U2VydmljZVByb3ZpZGVyJyxcbiAgICAgICAgYWN0aW9uOiAnZGVzY3JpYmVVc2VyUG9vbENsaWVudCcsXG4gICAgICAgIHBhcmFtZXRlcnM6IHtcbiAgICAgICAgICBVc2VyUG9vbElkOiBwcm9wcy5hdXRoVXNlclBvb2xJZCxcbiAgICAgICAgICBDbGllbnRJZDogcHJvcHMuYXV0aE0ybUNsaWVudElkLFxuICAgICAgICB9LFxuICAgICAgICBwaHlzaWNhbFJlc291cmNlSWQ6IGNyLlBoeXNpY2FsUmVzb3VyY2VJZC5vZignbTJtLWNsaWVudC1zZWNyZXQnKSxcbiAgICAgIH0sXG4gICAgICBwb2xpY3k6IGNyLkF3c0N1c3RvbVJlc291cmNlUG9saWN5LmZyb21TdGF0ZW1lbnRzKFtcbiAgICAgICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICAgIGVmZmVjdDogaWFtLkVmZmVjdC5BTExPVyxcbiAgICAgICAgICBhY3Rpb25zOiBbJ2NvZ25pdG8taWRwOkRlc2NyaWJlVXNlclBvb2xDbGllbnQnXSxcbiAgICAgICAgICByZXNvdXJjZXM6IFtwcm9wcy5hdXRoVXNlclBvb2xBcm5dLFxuICAgICAgICB9KSxcbiAgICAgIF0pLFxuICAgIH0pO1xuXG4gICAgY29uc3QgbTJtQ2xpZW50U2VjcmV0ID0gZGVzY3JpYmVNMk1DbGllbnQuZ2V0UmVzcG9uc2VGaWVsZCgnVXNlclBvb2xDbGllbnQuQ2xpZW50U2VjcmV0Jyk7XG5cbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG4gICAgLy8gR2F0ZXdheSBUb2tlbiBFeGNoYW5nZSBQb2xpY3kgKG1hbmFnZWQgcG9saWN5LCB3aWxkY2FyZClcbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5cbiAgICBjb25zdCB0b2tlbkV4Y2hhbmdlUG9saWN5ID0gbmV3IGlhbS5NYW5hZ2VkUG9saWN5KHRoaXMsICdHYXRld2F5VG9rZW5FeGNoYW5nZVBvbGljeScsIHtcbiAgICAgIHN0YXRlbWVudHM6IFtcbiAgICAgICAgbmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgICAgIHNpZDogJ0FnZW50Q29yZUlkZW50aXR5VG9rZW5FeGNoYW5nZScsXG4gICAgICAgICAgZWZmZWN0OiBpYW0uRWZmZWN0LkFMTE9XLFxuICAgICAgICAgIGFjdGlvbnM6IFtcbiAgICAgICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpHZXRXb3JrbG9hZEFjY2Vzc1Rva2VuJyxcbiAgICAgICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpHZXRSZXNvdXJjZU9hdXRoMlRva2VuJyxcbiAgICAgICAgICBdLFxuICAgICAgICAgIHJlc291cmNlczogWycqJ10sXG4gICAgICAgIH0pLFxuICAgICAgXSxcbiAgICB9KTtcblxuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbiAgICAvLyBHYXRld2F5IFNlcnZpY2UgUm9sZVxuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cblxuICAgIGNvbnN0IGdhdGV3YXlSb2xlID0gbmV3IGlhbS5Sb2xlKHRoaXMsICdHYXRld2F5U2VydmljZVJvbGUnLCB7XG4gICAgICBkZXNjcmlwdGlvbjogJ1NlcnZpY2Ugcm9sZSBmb3IgQ2xvdWRPcHMgQWdlbnRDb3JlIEdhdGV3YXknLFxuICAgICAgYXNzdW1lZEJ5OiBuZXcgaWFtLlNlcnZpY2VQcmluY2lwYWwoJ2JlZHJvY2stYWdlbnRjb3JlLmFtYXpvbmF3cy5jb20nKSxcbiAgICAgIG1hbmFnZWRQb2xpY2llczogW3Rva2VuRXhjaGFuZ2VQb2xpY3ldLFxuICAgIH0pO1xuXG4gICAgLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuICAgIC8vIE9BdXRoIFByb3ZpZGVyIChMYW1iZGEgY3VzdG9tIHJlc291cmNlKVxuICAgIC8vIFVzZXMgQXV0aFN0YWNrJ3MgQ29nbml0byBmb3Igb3V0Ym91bmQgYXV0aCB0byBNQ1AgcnVudGltZXNcbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5cbiAgICBjb25zdCBvYXV0aFByb3ZpZGVyRm4gPSBuZXcgbGFtYmRhLkZ1bmN0aW9uKHRoaXMsICdPQXV0aFByb3ZpZGVyRnVuY3Rpb24nLCB7XG4gICAgICBydW50aW1lOiBsYW1iZGEuUnVudGltZS5QWVRIT05fM18xNCxcbiAgICAgIGhhbmRsZXI6ICdpbmRleC5oYW5kbGVyJyxcbiAgICAgIHRpbWVvdXQ6IGNkay5EdXJhdGlvbi5taW51dGVzKDIpLFxuICAgICAgY29kZTogbGFtYmRhLkNvZGUuZnJvbUlubGluZShgXG5pbXBvcnQganNvblxuaW1wb3J0IGxvZ2dpbmdcbmltcG9ydCBvc1xuaW1wb3J0IHVybGxpYi5yZXF1ZXN0XG5pbXBvcnQgYm90bzNcblxubG9nZ2VyID0gbG9nZ2luZy5nZXRMb2dnZXIoKVxubG9nZ2VyLnNldExldmVsKGxvZ2dpbmcuSU5GTylcblxuZGVmIHNlbmRfY2ZuX3Jlc3BvbnNlKGV2ZW50LCBzdGF0dXMsIGRhdGE9Tm9uZSwgcmVhc29uPU5vbmUsIHBoeXNpY2FsX2lkPU5vbmUpOlxuICAgIHJlc3BvbnNlX2JvZHkgPSBqc29uLmR1bXBzKHtcbiAgICAgICAgJ1N0YXR1cyc6IHN0YXR1cyxcbiAgICAgICAgJ1JlYXNvbic6IHJlYXNvbiBvciAnU2VlIENsb3VkV2F0Y2ggTG9ncycsXG4gICAgICAgICdQaHlzaWNhbFJlc291cmNlSWQnOiBwaHlzaWNhbF9pZCBvciBldmVudC5nZXQoJ1BoeXNpY2FsUmVzb3VyY2VJZCcsIGV2ZW50WydSZXF1ZXN0SWQnXSksXG4gICAgICAgICdTdGFja0lkJzogZXZlbnRbJ1N0YWNrSWQnXSxcbiAgICAgICAgJ1JlcXVlc3RJZCc6IGV2ZW50WydSZXF1ZXN0SWQnXSxcbiAgICAgICAgJ0xvZ2ljYWxSZXNvdXJjZUlkJzogZXZlbnRbJ0xvZ2ljYWxSZXNvdXJjZUlkJ10sXG4gICAgICAgICdEYXRhJzogZGF0YSBvciB7fSxcbiAgICB9KVxuICAgIHJlc3BvbnNlX3VybCA9IGV2ZW50WydSZXNwb25zZVVSTCddXG4gICAgaWYgbm90IHJlc3BvbnNlX3VybC5zdGFydHN3aXRoKCdodHRwczovLycpOlxuICAgICAgICByYWlzZSBWYWx1ZUVycm9yKGYnSW52YWxpZCByZXNwb25zZSBVUkwgc2NoZW1lJylcbiAgICByZXEgPSB1cmxsaWIucmVxdWVzdC5SZXF1ZXN0KFxuICAgICAgICByZXNwb25zZV91cmwsXG4gICAgICAgIGRhdGE9cmVzcG9uc2VfYm9keS5lbmNvZGUoJ3V0Zi04JyksXG4gICAgICAgIGhlYWRlcnM9eydDb250ZW50LVR5cGUnOiAnJ30sXG4gICAgICAgIG1ldGhvZD0nUFVUJyxcbiAgICApXG4gICAgdXJsbGliLnJlcXVlc3QudXJsb3BlbihyZXEpXG5cbmRlZiBoYW5kbGVyKGV2ZW50LCBjb250ZXh0KTpcbiAgICBsb2dnZXIuaW5mbygnUmVxdWVzdCB0eXBlOiAlcycsIGV2ZW50WydSZXF1ZXN0VHlwZSddKVxuICAgIHJlcXVlc3RfdHlwZSA9IGV2ZW50WydSZXF1ZXN0VHlwZSddXG4gICAgcHJvcHMgPSBldmVudFsnUmVzb3VyY2VQcm9wZXJ0aWVzJ11cbiAgICBwcm92aWRlcl9uYW1lID0gcHJvcHMuZ2V0KCdQcm92aWRlck5hbWUnLCAnJylcbiAgICByZWdpb24gPSBwcm9wcy5nZXQoJ1JlZ2lvbicpIG9yIG9zLmVudmlyb24uZ2V0KCdBV1NfUkVHSU9OJylcbiAgICBjbGllbnQgPSBib3RvMy5jbGllbnQoJ2JlZHJvY2stYWdlbnRjb3JlLWNvbnRyb2wnLCByZWdpb25fbmFtZT1yZWdpb24pXG5cbiAgICBpZiByZXF1ZXN0X3R5cGUgPT0gJ0RlbGV0ZSc6XG4gICAgICAgIHRyeTpcbiAgICAgICAgICAgIGNsaWVudC5kZWxldGVfb2F1dGgyX2NyZWRlbnRpYWxfcHJvdmlkZXIobmFtZT1wcm92aWRlcl9uYW1lKVxuICAgICAgICAgICAgc2VuZF9jZm5fcmVzcG9uc2UoZXZlbnQsICdTVUNDRVNTJylcbiAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbjpcbiAgICAgICAgICAgIHNlbmRfY2ZuX3Jlc3BvbnNlKGV2ZW50LCAnU1VDQ0VTUycpXG4gICAgICAgIHJldHVyblxuXG4gICAgdHJ5OlxuICAgICAgICByZXNwb25zZSA9IGNsaWVudC5jcmVhdGVfb2F1dGgyX2NyZWRlbnRpYWxfcHJvdmlkZXIoXG4gICAgICAgICAgICBuYW1lPXByb3ZpZGVyX25hbWUsXG4gICAgICAgICAgICBjcmVkZW50aWFsUHJvdmlkZXJWZW5kb3I9J0N1c3RvbU9hdXRoMicsXG4gICAgICAgICAgICBvYXV0aDJQcm92aWRlckNvbmZpZ0lucHV0PXtcbiAgICAgICAgICAgICAgICAnY3VzdG9tT2F1dGgyUHJvdmlkZXJDb25maWcnOiB7XG4gICAgICAgICAgICAgICAgICAgICdvYXV0aERpc2NvdmVyeSc6IHtcbiAgICAgICAgICAgICAgICAgICAgICAgICdkaXNjb3ZlcnlVcmwnOiBwcm9wcy5nZXQoJ0Rpc2NvdmVyeVVybCcsICcnKSxcbiAgICAgICAgICAgICAgICAgICAgfSxcbiAgICAgICAgICAgICAgICAgICAgJ2NsaWVudElkJzogcHJvcHMuZ2V0KCdDbGllbnRJZCcsICcnKSxcbiAgICAgICAgICAgICAgICAgICAgJ2NsaWVudFNlY3JldCc6IHByb3BzLmdldCgnQ2xpZW50U2VjcmV0JywgJycpLFxuICAgICAgICAgICAgICAgIH0sXG4gICAgICAgICAgICB9LFxuICAgICAgICApXG4gICAgICAgIHByb3ZpZGVyX2FybiA9IHJlc3BvbnNlLmdldCgnY3JlZGVudGlhbFByb3ZpZGVyQXJuJywgJycpXG4gICAgICAgIHNlY3JldF9hcm4gPSByZXNwb25zZS5nZXQoJ2NsaWVudFNlY3JldEFybicsIHt9KS5nZXQoJ3NlY3JldEFybicsICcnKVxuICAgICAgICBsb2dnZXIuaW5mbyhmJ0NyZWF0ZWQgcHJvdmlkZXI6IHtwcm92aWRlcl9hcm59JylcbiAgICAgICAgc2VuZF9jZm5fcmVzcG9uc2UoZXZlbnQsICdTVUNDRVNTJywgZGF0YT17XG4gICAgICAgICAgICAnUHJvdmlkZXJBcm4nOiBwcm92aWRlcl9hcm4sXG4gICAgICAgICAgICAnU2VjcmV0QXJuJzogc2VjcmV0X2FybixcbiAgICAgICAgfSwgcGh5c2ljYWxfaWQ9cHJvdmlkZXJfbmFtZSlcbiAgICBleGNlcHQgRXhjZXB0aW9uIGFzIGU6XG4gICAgICAgIGxvZ2dlci5lcnJvcihmJ0NyZWF0ZSBmYWlsZWQ6IHtlfScpXG4gICAgICAgIHNlbmRfY2ZuX3Jlc3BvbnNlKGV2ZW50LCAnRkFJTEVEJywgcmVhc29uPXN0cihlKSlcbmApLFxuICAgIH0pO1xuXG4gICAgLy8gV2lsZGNhcmQgcmVzb3VyY2UgaXMgUkVRVUlSRUQgaGVyZSBhbmQgY2Fubm90IGJlIHNjb3BlZCBmdXJ0aGVyOiB0aGVzZSBhcmVcbiAgICAvLyBhY2NvdW50LWxldmVsIGNvbnRyb2wtcGxhbmUgYWN0aW9ucyBvbiB0aGUgQWdlbnRDb3JlIGlkZW50aXR5IHN0b3JlLiBUaGVcbiAgICAvLyBPQXV0aDIgY3JlZGVudGlhbCBwcm92aWRlciBhbmQgdG9rZW4gdmF1bHQgZG8gbm90IGV4aXN0IHlldCAodGhpcyBjdXN0b21cbiAgICAvLyByZXNvdXJjZSBDUkVBVEVTIHRoZW0pLCBzbyB0aGVpciBBUk5zIGFyZSB1bmtub3duIGF0IHBvbGljeS1kZWZpbml0aW9uXG4gICAgLy8gdGltZSwgYW5kIEFnZW50Q29yZSBkb2VzIG5vdCBzdXBwb3J0IHJlc291cmNlLWxldmVsIHNjb3BpbmcgZm9yIHRoZVxuICAgIC8vIENyZWF0ZSovR2V0KiB0b2tlbi12YXVsdCAvIGNyZWRlbnRpYWwtcHJvdmlkZXIgYWN0aW9ucy4gVGhlIGJsYXN0IHJhZGl1c1xuICAgIC8vIGlzIGNvbnRhaW5lZCB0byB0aGUgYmVkcm9jay1hZ2VudGNvcmUgaWRlbnRpdHkgQVBJcyAobm8gZGF0YS1wbGFuZSBvciBJQU1cbiAgICAvLyBhY3Rpb25zKSwgdGhlIGZ1bmN0aW9uIHJ1bnMgb25seSBhcyBhIENsb3VkRm9ybWF0aW9uIGN1c3RvbSByZXNvdXJjZSwgYW5kXG4gICAgLy8gdGhlIHJlbGF0ZWQgU2VjcmV0cyBNYW5hZ2VyIGdyYW50IGJlbG93IElTIHNjb3BlZCB0byB0aGVcbiAgICAvLyBiZWRyb2NrLWFnZW50Y29yZS1pZGVudGl0eSogc2VjcmV0IHByZWZpeC5cbiAgICBvYXV0aFByb3ZpZGVyRm4uYWRkVG9Sb2xlUG9saWN5KG5ldyBpYW0uUG9saWN5U3RhdGVtZW50KHtcbiAgICAgIHNpZDogJ0FnZW50Q29yZUlkZW50aXR5UHJvdmlkZXJNYW5hZ2VtZW50JyxcbiAgICAgIGVmZmVjdDogaWFtLkVmZmVjdC5BTExPVyxcbiAgICAgIGFjdGlvbnM6IFtcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkNyZWF0ZU9hdXRoMkNyZWRlbnRpYWxQcm92aWRlcicsXG4gICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpEZWxldGVPYXV0aDJDcmVkZW50aWFsUHJvdmlkZXInLFxuICAgICAgICAnYmVkcm9jay1hZ2VudGNvcmU6R2V0T2F1dGgyQ3JlZGVudGlhbFByb3ZpZGVyJyxcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkNyZWF0ZVRva2VuVmF1bHQnLFxuICAgICAgICAnYmVkcm9jay1hZ2VudGNvcmU6R2V0VG9rZW5WYXVsdCcsXG4gICAgICBdLFxuICAgICAgcmVzb3VyY2VzOiBbJyonXSxcbiAgICB9KSk7XG5cbiAgICBvYXV0aFByb3ZpZGVyRm4uYWRkVG9Sb2xlUG9saWN5KG5ldyBpYW0uUG9saWN5U3RhdGVtZW50KHtcbiAgICAgIGVmZmVjdDogaWFtLkVmZmVjdC5BTExPVyxcbiAgICAgIGFjdGlvbnM6IFtcbiAgICAgICAgJ3NlY3JldHNtYW5hZ2VyOkNyZWF0ZVNlY3JldCcsXG4gICAgICAgICdzZWNyZXRzbWFuYWdlcjpEZWxldGVTZWNyZXQnLFxuICAgICAgICAnc2VjcmV0c21hbmFnZXI6UHV0U2VjcmV0VmFsdWUnLFxuICAgICAgICAnc2VjcmV0c21hbmFnZXI6VGFnUmVzb3VyY2UnLFxuICAgICAgXSxcbiAgICAgIHJlc291cmNlczogW1xuICAgICAgICBgYXJuOmF3czpzZWNyZXRzbWFuYWdlcjoke3RoaXMucmVnaW9ufToke3RoaXMuYWNjb3VudH06c2VjcmV0OmJlZHJvY2stYWdlbnRjb3JlLWlkZW50aXR5KmAsXG4gICAgICBdLFxuICAgIH0pKTtcblxuICAgIGNvbnN0IG9hdXRoUHJvdmlkZXIgPSBuZXcgY2RrLkN1c3RvbVJlc291cmNlKHRoaXMsICdPQXV0aFByb3ZpZGVyJywge1xuICAgICAgc2VydmljZVRva2VuOiBvYXV0aFByb3ZpZGVyRm4uZnVuY3Rpb25Bcm4sXG4gICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgIFByb3ZpZGVyTmFtZTogYCR7dGhpcy5zdGFja05hbWV9LW9hdXRoLXByb3ZpZGVyYCxcbiAgICAgICAgRGlzY292ZXJ5VXJsOiBgaHR0cHM6Ly9jb2duaXRvLWlkcC4ke3RoaXMucmVnaW9ufS5hbWF6b25hd3MuY29tLyR7cHJvcHMuYXV0aFVzZXJQb29sSWR9Ly53ZWxsLWtub3duL29wZW5pZC1jb25maWd1cmF0aW9uYCxcbiAgICAgICAgQ2xpZW50SWQ6IHByb3BzLmF1dGhNMm1DbGllbnRJZCxcbiAgICAgICAgQ2xpZW50U2VjcmV0OiBtMm1DbGllbnRTZWNyZXQsXG4gICAgICAgIFJlZ2lvbjogdGhpcy5yZWdpb24sXG4gICAgICB9LFxuICAgIH0pO1xuXG4gICAgY29uc3Qgb2F1dGhQcm92aWRlckFybiA9IG9hdXRoUHJvdmlkZXIuZ2V0QXR0U3RyaW5nKCdQcm92aWRlckFybicpO1xuICAgIGNvbnN0IG9hdXRoU2VjcmV0QXJuID0gb2F1dGhQcm92aWRlci5nZXRBdHRTdHJpbmcoJ1NlY3JldEFybicpO1xuXG4gICAgLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuICAgIC8vIERlZmF1bHQgUG9saWN5IG9uIEdhdGV3YXkgUm9sZSAoc2NvcGVkIHRvIE9BdXRoIHByb3ZpZGVyIHJlc291cmNlcylcbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5cbiAgICBnYXRld2F5Um9sZS5hZGRUb1BvbGljeShuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICBlZmZlY3Q6IGlhbS5FZmZlY3QuQUxMT1csXG4gICAgICBhY3Rpb25zOiBbXG4gICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpHZXRSZXNvdXJjZU9hdXRoMlRva2VuJyxcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkdldFdvcmtsb2FkQWNjZXNzVG9rZW4nLFxuICAgICAgICAnc2VjcmV0c21hbmFnZXI6R2V0U2VjcmV0VmFsdWUnLFxuICAgICAgICAnc2VjcmV0c21hbmFnZXI6RGVzY3JpYmVTZWNyZXQnLFxuICAgICAgXSxcbiAgICAgIHJlc291cmNlczogW29hdXRoUHJvdmlkZXJBcm4sIG9hdXRoU2VjcmV0QXJuXSxcbiAgICB9KSk7XG5cbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG4gICAgLy8gQWdlbnRDb3JlIFBvbGljeSBFbmdpbmUgKExhbWJkYSBjdXN0b20gcmVzb3VyY2UpXG4gICAgLy9cbiAgICAvLyBUaGUgaW5zdGFsbGVkIENESyBhbHBoYSBtb2R1bGUgKEBhd3MtY2RrL2F3cy1iZWRyb2NrLWFnZW50Y29yZS1hbHBoYVxuICAgIC8vIDIuMjM1LngpIGRvZXMgTk9UIHlldCBzaGlwIHRoZSBQb2xpY3kgc3VibW9kdWxlIChQb2xpY3lFbmdpbmUgLyBQb2xpY3kgL1xuICAgIC8vIFBvbGljeVN0YXRlbWVudCkg4oCUIHRob3NlIGNvbnN0cnVjdHMgd2VyZSBhZGRlZCBpbiBhIGxhdGVyIGFscGhhIHJlbGVhc2UuXG4gICAgLy8gVGhlcmUgaXMgYWxzbyBubyBmaXJzdC1jbGFzcyBMMSBmb3IgdGhlIGVuZ2luZS9wb2xpY2llcyAob25seSB0aGVcbiAgICAvLyBnYXRld2F5LXNpZGUgYFBvbGljeUVuZ2luZUNvbmZpZ3VyYXRpb25gIGV4aXN0cykuIFdlIHRoZXJlZm9yZSBjcmVhdGUgdGhlXG4gICAgLy8gZW5naW5lIGFuZCBpdHMgQ2VkYXIgcG9saWNpZXMgdmlhIHRoZSBgYmVkcm9jay1hZ2VudGNvcmUtY29udHJvbGAgY29udHJvbFxuICAgIC8vIHBsYW5lIGJlaGluZCBhIENESyBjdXN0b20gcmVzb3VyY2UsIG1pcnJvcmluZyB0aGUgT0F1dGhQcm92aWRlciBwYXR0ZXJuXG4gICAgLy8gYWJvdmUuXG4gICAgLy9cbiAgICAvLyBGbG93OlxuICAgIC8vICAgMS4gUG9saWN5RW5naW5lIGN1c3RvbSByZXNvdXJjZSAgLT4gY3JlYXRlX3BvbGljeV9lbmdpbmUsIHdhaXQgQUNUSVZFLFxuICAgIC8vICAgICAgcmV0dXJucyB0aGUgZW5naW5lIEFSTi9JRC5cbiAgICAvLyAgIDIuIEdhdGV3YXkgY2FycmllcyBQb2xpY3lFbmdpbmVDb25maWd1cmF0aW9uLkFybiA9IGVuZ2luZSBBUk4gc28gdGhlXG4gICAgLy8gICAgICBlbmdpbmUgaXMgYXNzb2NpYXRlZCB3aXRoIHRoZSBnYXRld2F5IChNb2RlID0gRU5GT1JDRSkuXG4gICAgLy8gICAzLiBQb2xpY3lFbmdpbmVQb2xpY2llcyBjdXN0b20gcmVzb3VyY2UgLT4gY3JlYXRlX3BvbGljeSBmb3IgZWFjaCBDZWRhclxuICAgIC8vICAgICAgc3RhdGVtZW50LiBJdCBkZXBlbmRzIG9uIHRoZSBnYXRld2F5ICsgYWxsIHRhcmdldHMgc28gdGhlIENlZGFyXG4gICAgLy8gICAgICBzY2hlbWEgKGdlbmVyYXRlZCBmcm9tIHRoZSB0YXJnZXRzJyB0b29sIGlucHV0IHNjaGVtYXMpIGV4aXN0cyB3aGVuXG4gICAgLy8gICAgICB0aGUgcG9saWNpZXMgYXJlIHZhbGlkYXRlZC5cbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5cbiAgICBjb25zdCBwb2xpY3lFbmdpbmVGbiA9IG5ldyBsYW1iZGEuRnVuY3Rpb24odGhpcywgJ1BvbGljeUVuZ2luZUZ1bmN0aW9uJywge1xuICAgICAgcnVudGltZTogbGFtYmRhLlJ1bnRpbWUuUFlUSE9OXzNfMTQsXG4gICAgICBoYW5kbGVyOiAnaW5kZXguaGFuZGxlcicsXG4gICAgICB0aW1lb3V0OiBjZGsuRHVyYXRpb24ubWludXRlcygxMCksXG4gICAgICBjb2RlOiBsYW1iZGEuQ29kZS5mcm9tSW5saW5lKGBcbmltcG9ydCBqc29uXG5pbXBvcnQgbG9nZ2luZ1xuaW1wb3J0IG9zXG5pbXBvcnQgcmVcbmltcG9ydCB0aW1lXG5pbXBvcnQgdXJsbGliLnJlcXVlc3RcbmltcG9ydCBib3RvM1xuZnJvbSBib3RvY29yZS5leGNlcHRpb25zIGltcG9ydCBDbGllbnRFcnJvclxuXG5sb2dnZXIgPSBsb2dnaW5nLmdldExvZ2dlcigpXG5sb2dnZXIuc2V0TGV2ZWwobG9nZ2luZy5JTkZPKVxuXG5cbmRlZiBfY2xpZW50X3Rva2VuKHZhbHVlKTpcbiAgICAjIGNsaWVudFRva2VuIG11c3QgbWF0Y2ggXlthLXpBLVowLTldKC0qW2EtekEtWjAtOV0pezAsMjU2fSQg4oCUIG5vXG4gICAgIyB1bmRlcnNjb3Jlcy4gUmVkdWNlIHRvIGFscGhhbnVtZXJpY3Mgb25seSAoYWx3YXlzIHZhbGlkKSBhbmQgY2FwIGxlbmd0aC5cbiAgICB0b2tlbiA9IHJlLnN1YihyJ1teYS16QS1aMC05XScsICcnLCB2YWx1ZSlcbiAgICByZXR1cm4gdG9rZW5bOjI1Nl0gb3IgJ3Rva2VuJ1xuXG5cbmRlZiBzZW5kX2Nmbl9yZXNwb25zZShldmVudCwgc3RhdHVzLCBkYXRhPU5vbmUsIHJlYXNvbj1Ob25lLCBwaHlzaWNhbF9pZD1Ob25lKTpcbiAgICByZXNwb25zZV9ib2R5ID0ganNvbi5kdW1wcyh7XG4gICAgICAgICdTdGF0dXMnOiBzdGF0dXMsXG4gICAgICAgICdSZWFzb24nOiByZWFzb24gb3IgJ1NlZSBDbG91ZFdhdGNoIExvZ3MnLFxuICAgICAgICAnUGh5c2ljYWxSZXNvdXJjZUlkJzogcGh5c2ljYWxfaWQgb3IgZXZlbnQuZ2V0KCdQaHlzaWNhbFJlc291cmNlSWQnLCBldmVudFsnUmVxdWVzdElkJ10pLFxuICAgICAgICAnU3RhY2tJZCc6IGV2ZW50WydTdGFja0lkJ10sXG4gICAgICAgICdSZXF1ZXN0SWQnOiBldmVudFsnUmVxdWVzdElkJ10sXG4gICAgICAgICdMb2dpY2FsUmVzb3VyY2VJZCc6IGV2ZW50WydMb2dpY2FsUmVzb3VyY2VJZCddLFxuICAgICAgICAnRGF0YSc6IGRhdGEgb3Ige30sXG4gICAgfSlcbiAgICByZXNwb25zZV91cmwgPSBldmVudFsnUmVzcG9uc2VVUkwnXVxuICAgIGlmIG5vdCByZXNwb25zZV91cmwuc3RhcnRzd2l0aCgnaHR0cHM6Ly8nKTpcbiAgICAgICAgcmFpc2UgVmFsdWVFcnJvcignSW52YWxpZCByZXNwb25zZSBVUkwgc2NoZW1lJylcbiAgICByZXEgPSB1cmxsaWIucmVxdWVzdC5SZXF1ZXN0KFxuICAgICAgICByZXNwb25zZV91cmwsXG4gICAgICAgIGRhdGE9cmVzcG9uc2VfYm9keS5lbmNvZGUoJ3V0Zi04JyksXG4gICAgICAgIGhlYWRlcnM9eydDb250ZW50LVR5cGUnOiAnJ30sXG4gICAgICAgIG1ldGhvZD0nUFVUJyxcbiAgICApXG4gICAgdXJsbGliLnJlcXVlc3QudXJsb3BlbihyZXEpXG5cblxuZGVmIF9pc19jb25mbGljdChlcnIpOlxuICAgIGNvZGUgPSBlcnIucmVzcG9uc2UuZ2V0KCdFcnJvcicsIHt9KS5nZXQoJ0NvZGUnLCAnJykgaWYgaXNpbnN0YW5jZShlcnIsIENsaWVudEVycm9yKSBlbHNlICcnXG4gICAgcmV0dXJuICdDb25mbGljdCcgaW4gY29kZSBvciAnQWxyZWFkeUV4aXN0cycgaW4gY29kZVxuXG5cbmRlZiBfZmluZF9lbmdpbmVfYnlfbmFtZShjbGllbnQsIG5hbWUpOlxuICAgIHRyeTpcbiAgICAgICAgdG9rZW4gPSBOb25lXG4gICAgICAgIHdoaWxlIFRydWU6XG4gICAgICAgICAgICBrd2FyZ3MgPSB7J25leHRUb2tlbic6IHRva2VufSBpZiB0b2tlbiBlbHNlIHt9XG4gICAgICAgICAgICByZXNwID0gY2xpZW50Lmxpc3RfcG9saWN5X2VuZ2luZXMoKiprd2FyZ3MpXG4gICAgICAgICAgICBmb3IgaXRlbSBpbiByZXNwLmdldCgncG9saWN5RW5naW5lcycsIFtdKSBvciByZXNwLmdldCgnaXRlbXMnLCBbXSk6XG4gICAgICAgICAgICAgICAgaWYgaXRlbS5nZXQoJ25hbWUnKSA9PSBuYW1lOlxuICAgICAgICAgICAgICAgICAgICByZXR1cm4gaXRlbVxuICAgICAgICAgICAgdG9rZW4gPSByZXNwLmdldCgnbmV4dFRva2VuJylcbiAgICAgICAgICAgIGlmIG5vdCB0b2tlbjpcbiAgICAgICAgICAgICAgICBicmVha1xuICAgIGV4Y2VwdCBFeGNlcHRpb24gYXMgZXg6XG4gICAgICAgIGxvZ2dlci53YXJuaW5nKGYnbGlzdF9wb2xpY3lfZW5naW5lcyBmYWlsZWQ6IHtleH0nKVxuICAgIHJldHVybiBOb25lXG5cblxuZGVmIF9lbmdpbmVfaWQoaXRlbSk6XG4gICAgcmV0dXJuIGl0ZW0uZ2V0KCdwb2xpY3lFbmdpbmVJZCcpIG9yIGl0ZW0uZ2V0KCdpZCcpXG5cblxuZGVmIF93YWl0X2VuZ2luZV9hY3RpdmUoY2xpZW50LCBlbmdpbmVfaWQsIHRpbWVvdXRfcz00ODApOlxuICAgIGRlYWRsaW5lID0gdGltZS50aW1lKCkgKyB0aW1lb3V0X3NcbiAgICB3aGlsZSB0aW1lLnRpbWUoKSA8IGRlYWRsaW5lOlxuICAgICAgICByZXNwID0gY2xpZW50LmdldF9wb2xpY3lfZW5naW5lKHBvbGljeUVuZ2luZUlkPWVuZ2luZV9pZClcbiAgICAgICAgc3RhdHVzID0gcmVzcC5nZXQoJ3N0YXR1cycpXG4gICAgICAgIGxvZ2dlci5pbmZvKGYnZW5naW5lIHtlbmdpbmVfaWR9IHN0YXR1cz17c3RhdHVzfScpXG4gICAgICAgIGlmIHN0YXR1cyA9PSAnQUNUSVZFJzpcbiAgICAgICAgICAgIHJldHVybiByZXNwXG4gICAgICAgIGlmIHN0YXR1cyBhbmQgc3RhdHVzLmVuZHN3aXRoKCdGQUlMRUQnKTpcbiAgICAgICAgICAgIHJhaXNlIFJ1bnRpbWVFcnJvcihmJ2VuZ2luZSB7ZW5naW5lX2lkfSB7c3RhdHVzfToge3Jlc3AuZ2V0KFwic3RhdHVzUmVhc29uc1wiKX0nKVxuICAgICAgICB0aW1lLnNsZWVwKDUpXG4gICAgcmFpc2UgVGltZW91dEVycm9yKGYnZW5naW5lIHtlbmdpbmVfaWR9IG5vdCBBQ1RJVkUgd2l0aGluIHt0aW1lb3V0X3N9cycpXG5cblxuZGVmIF9saXN0X3BvbGljeV9pZHMoY2xpZW50LCBlbmdpbmVfaWQpOlxuICAgIGlkcyA9IFtdXG4gICAgdG9rZW4gPSBOb25lXG4gICAgd2hpbGUgVHJ1ZTpcbiAgICAgICAga3dhcmdzID0geydwb2xpY3lFbmdpbmVJZCc6IGVuZ2luZV9pZH1cbiAgICAgICAgaWYgdG9rZW46XG4gICAgICAgICAgICBrd2FyZ3NbJ25leHRUb2tlbiddID0gdG9rZW5cbiAgICAgICAgcmVzcCA9IGNsaWVudC5saXN0X3BvbGljaWVzKCoqa3dhcmdzKVxuICAgICAgICBmb3IgaXRlbSBpbiByZXNwLmdldCgncG9saWNpZXMnLCBbXSkgb3IgcmVzcC5nZXQoJ2l0ZW1zJywgW10pOlxuICAgICAgICAgICAgcGlkID0gaXRlbS5nZXQoJ3BvbGljeUlkJykgb3IgaXRlbS5nZXQoJ2lkJylcbiAgICAgICAgICAgIGlmIHBpZDpcbiAgICAgICAgICAgICAgICBpZHMuYXBwZW5kKHBpZClcbiAgICAgICAgdG9rZW4gPSByZXNwLmdldCgnbmV4dFRva2VuJylcbiAgICAgICAgaWYgbm90IHRva2VuOlxuICAgICAgICAgICAgYnJlYWtcbiAgICByZXR1cm4gaWRzXG5cblxuZGVmIF9kZWxldGVfcG9saWNpZXMoY2xpZW50LCBlbmdpbmVfaWQsIHRpbWVvdXRfcz0xMjApOlxuICAgICMgZGVsZXRlX3BvbGljeSBpcyBhc3luY2hyb25vdXMsIHNvIGlzc3VlIGRlbGV0ZXMgZm9yIGV2ZXJ5IGV4aXN0aW5nIHBvbGljeVxuICAgICMgYW5kIHRoZW4gV0FJVCB1bnRpbCB0aGV5IGFyZSBhbGwgYWN0dWFsbHkgZ29uZS4gUmVjcmVhdGluZyBhIHBvbGljeSB3aXRoXG4gICAgIyB0aGUgc2FtZSBuYW1lIHdoaWxlIGEgcHJpb3Igb25lIGlzIHN0aWxsIERFTEVUSU5HIHJhaXNlcyBhIGNvbmZsaWN0LlxuICAgIHRyeTpcbiAgICAgICAgZm9yIHBpZCBpbiBfbGlzdF9wb2xpY3lfaWRzKGNsaWVudCwgZW5naW5lX2lkKTpcbiAgICAgICAgICAgIHRyeTpcbiAgICAgICAgICAgICAgICBjbGllbnQuZGVsZXRlX3BvbGljeShwb2xpY3lFbmdpbmVJZD1lbmdpbmVfaWQsIHBvbGljeUlkPXBpZClcbiAgICAgICAgICAgIGV4Y2VwdCBFeGNlcHRpb24gYXMgZXg6XG4gICAgICAgICAgICAgICAgbG9nZ2VyLndhcm5pbmcoZidkZWxldGVfcG9saWN5IHtwaWR9IGZhaWxlZDoge2V4fScpXG4gICAgZXhjZXB0IEV4Y2VwdGlvbiBhcyBleDpcbiAgICAgICAgbG9nZ2VyLndhcm5pbmcoZidsaXN0X3BvbGljaWVzIGZhaWxlZCBkdXJpbmcgZGVsZXRlOiB7ZXh9JylcbiAgICAgICAgcmV0dXJuXG5cbiAgICBkZWFkbGluZSA9IHRpbWUudGltZSgpICsgdGltZW91dF9zXG4gICAgd2hpbGUgdGltZS50aW1lKCkgPCBkZWFkbGluZTpcbiAgICAgICAgdHJ5OlxuICAgICAgICAgICAgcmVtYWluaW5nID0gX2xpc3RfcG9saWN5X2lkcyhjbGllbnQsIGVuZ2luZV9pZClcbiAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbiBhcyBleDpcbiAgICAgICAgICAgIGxvZ2dlci53YXJuaW5nKGYnbGlzdF9wb2xpY2llcyBmYWlsZWQgd2hpbGUgd2FpdGluZyBmb3IgZGVsZXRlOiB7ZXh9JylcbiAgICAgICAgICAgIHJldHVyblxuICAgICAgICBpZiBub3QgcmVtYWluaW5nOlxuICAgICAgICAgICAgcmV0dXJuXG4gICAgICAgIGxvZ2dlci5pbmZvKGYnd2FpdGluZyBmb3Ige2xlbihyZW1haW5pbmcpfSBwb2xpY2llcyB0byBmaW5pc2ggZGVsZXRpbmcnKVxuICAgICAgICB0aW1lLnNsZWVwKDQpXG4gICAgbG9nZ2VyLndhcm5pbmcoJ3RpbWVkIG91dCB3YWl0aW5nIGZvciBwb2xpY3kgZGVsZXRpb25zIHRvIGNvbXBsZXRlJylcblxuXG5kZWYgaGFuZGxlX2VuZ2luZShldmVudCwgY2xpZW50KTpcbiAgICBwcm9wcyA9IGV2ZW50WydSZXNvdXJjZVByb3BlcnRpZXMnXVxuICAgIG5hbWUgPSBwcm9wc1snRW5naW5lTmFtZSddXG4gICAgcmVxdWVzdF90eXBlID0gZXZlbnRbJ1JlcXVlc3RUeXBlJ11cblxuICAgIGlmIHJlcXVlc3RfdHlwZSA9PSAnRGVsZXRlJzpcbiAgICAgICAgZXhpc3RpbmcgPSBfZmluZF9lbmdpbmVfYnlfbmFtZShjbGllbnQsIG5hbWUpXG4gICAgICAgIGlmIGV4aXN0aW5nOlxuICAgICAgICAgICAgZWlkID0gX2VuZ2luZV9pZChleGlzdGluZylcbiAgICAgICAgICAgIF9kZWxldGVfcG9saWNpZXMoY2xpZW50LCBlaWQpXG4gICAgICAgICAgICB0cnk6XG4gICAgICAgICAgICAgICAgY2xpZW50LmRlbGV0ZV9wb2xpY3lfZW5naW5lKHBvbGljeUVuZ2luZUlkPWVpZClcbiAgICAgICAgICAgIGV4Y2VwdCBFeGNlcHRpb24gYXMgZXg6XG4gICAgICAgICAgICAgICAgbG9nZ2VyLndhcm5pbmcoZidkZWxldGVfcG9saWN5X2VuZ2luZSBmYWlsZWQ6IHtleH0nKVxuICAgICAgICBzZW5kX2Nmbl9yZXNwb25zZShldmVudCwgJ1NVQ0NFU1MnKVxuICAgICAgICByZXR1cm5cblxuICAgICMgQ3JlYXRlIC8gVXBkYXRlIChlbmdpbmUgbmFtZSBpcyBpbW11dGFibGUgLT4gcmV1c2UgaWYgaXQgYWxyZWFkeSBleGlzdHMpXG4gICAgIyBUaGUgY2xpZW50VG9rZW4gaXMgbWFkZSB1bmlxdWUgcGVyIENsb3VkRm9ybWF0aW9uIHJlcXVlc3QgKFJlcXVlc3RJZCkgc28gYVxuICAgICMgbGF0ZXIgc3RhY2sgcmVjcmVhdGlvbiBkb2VzIG5vdCBjb2xsaWRlIHdpdGggdGhlIGlkZW1wb3RlbmN5IHJlY29yZCBvZiBhXG4gICAgIyBwcmlvciAobm93LWRlbGV0ZWQpIGVuZ2luZSwgd2hpbGUgc3RpbGwgYmVpbmcgc3RhYmxlIGFjcm9zcyB0aGUgU0RLJ3Mgb3duXG4gICAgIyByZXRyaWVzIHdpdGhpbiBhIHNpbmdsZSBjcmVhdGUgY2FsbC5cbiAgICBlbmdpbmVfaWQgPSBOb25lXG4gICAgdHJ5OlxuICAgICAgICByZXNwID0gY2xpZW50LmNyZWF0ZV9wb2xpY3lfZW5naW5lKFxuICAgICAgICAgICAgbmFtZT1uYW1lLFxuICAgICAgICAgICAgZGVzY3JpcHRpb249cHJvcHMuZ2V0KCdEZXNjcmlwdGlvbicsICdDbG91ZE9wcyByb2xlLWJhc2VkIHRvb2wgYXV0aG9yaXphdGlvbiBlbmdpbmUnKSxcbiAgICAgICAgICAgIGNsaWVudFRva2VuPV9jbGllbnRfdG9rZW4obmFtZSArIGV2ZW50LmdldCgnUmVxdWVzdElkJywgJycpKSxcbiAgICAgICAgKVxuICAgICAgICBlbmdpbmVfaWQgPSByZXNwWydwb2xpY3lFbmdpbmVJZCddXG4gICAgZXhjZXB0IENsaWVudEVycm9yIGFzIGVycjpcbiAgICAgICAgaWYgX2lzX2NvbmZsaWN0KGVycik6XG4gICAgICAgICAgICBleGlzdGluZyA9IF9maW5kX2VuZ2luZV9ieV9uYW1lKGNsaWVudCwgbmFtZSlcbiAgICAgICAgICAgIGlmIG5vdCBleGlzdGluZzpcbiAgICAgICAgICAgICAgICByYWlzZVxuICAgICAgICAgICAgZW5naW5lX2lkID0gX2VuZ2luZV9pZChleGlzdGluZylcbiAgICAgICAgZWxzZTpcbiAgICAgICAgICAgIHJhaXNlXG5cbiAgICBfd2FpdF9lbmdpbmVfYWN0aXZlKGNsaWVudCwgZW5naW5lX2lkKVxuICAgIGVuZ2luZSA9IGNsaWVudC5nZXRfcG9saWN5X2VuZ2luZShwb2xpY3lFbmdpbmVJZD1lbmdpbmVfaWQpXG4gICAgc2VuZF9jZm5fcmVzcG9uc2UoZXZlbnQsICdTVUNDRVNTJywgZGF0YT17XG4gICAgICAgICdQb2xpY3lFbmdpbmVJZCc6IGVuZ2luZV9pZCxcbiAgICAgICAgJ1BvbGljeUVuZ2luZUFybic6IGVuZ2luZS5nZXQoJ3BvbGljeUVuZ2luZUFybicsICcnKSxcbiAgICB9LCBwaHlzaWNhbF9pZD1lbmdpbmVfaWQpXG5cblxuZGVmIF93YWl0X3BvbGljeV9hY3RpdmUoY2xpZW50LCBlbmdpbmVfaWQsIHBvbGljeV9pZCwgdGltZW91dF9zPTE4MCk6XG4gICAgIyBQb2xpY3kgY3JlYXRpb24gaXMgYXN5bmNocm9ub3VzOiBjcmVhdGVfcG9saWN5IHJldHVybnMgQ1JFQVRJTkcgYW5kIHRoZVxuICAgICMgQ2VkYXIgYW5hbHl6ZXIgdmFsaWRhdGVzIHRoZSBzdGF0ZW1lbnQgYWdhaW5zdCB0aGUgZ2F0ZXdheSdzIGdlbmVyYXRlZFxuICAgICMgc2NoZW1hIGFmdGVyd2FyZHMuIFBvbGwgdW50aWwgQUNUSVZFLCBhbmQgcmFpc2UgKGZhaWxpbmcgdGhlIGN1c3RvbVxuICAgICMgcmVzb3VyY2UpIG9uIENSRUFURV9GQUlMRUQgc28gYSBiYWQgcG9saWN5IGNhbiBuZXZlciBiZSBzaWxlbnRseSBhY2NlcHRlZC5cbiAgICBkZWFkbGluZSA9IHRpbWUudGltZSgpICsgdGltZW91dF9zXG4gICAgd2hpbGUgdGltZS50aW1lKCkgPCBkZWFkbGluZTpcbiAgICAgICAgcmVzcCA9IGNsaWVudC5nZXRfcG9saWN5KHBvbGljeUVuZ2luZUlkPWVuZ2luZV9pZCwgcG9saWN5SWQ9cG9saWN5X2lkKVxuICAgICAgICBzdGF0dXMgPSByZXNwLmdldCgnc3RhdHVzJylcbiAgICAgICAgbG9nZ2VyLmluZm8oZidwb2xpY3kge3BvbGljeV9pZH0gc3RhdHVzPXtzdGF0dXN9JylcbiAgICAgICAgaWYgc3RhdHVzID09ICdBQ1RJVkUnOlxuICAgICAgICAgICAgcmV0dXJuXG4gICAgICAgIGlmIHN0YXR1cyBhbmQgJ0ZBSUxFRCcgaW4gc3RhdHVzOlxuICAgICAgICAgICAgcmFpc2UgUnVudGltZUVycm9yKFxuICAgICAgICAgICAgICAgIGYncG9saWN5IHtwb2xpY3lfaWR9IHtzdGF0dXN9OiB7cmVzcC5nZXQoXCJzdGF0dXNSZWFzb25zXCIpfSdcbiAgICAgICAgICAgIClcbiAgICAgICAgdGltZS5zbGVlcCg0KVxuICAgIHJhaXNlIFRpbWVvdXRFcnJvcihmJ3BvbGljeSB7cG9saWN5X2lkfSBub3QgQUNUSVZFIHdpdGhpbiB7dGltZW91dF9zfXMnKVxuXG5cbmRlZiBoYW5kbGVfcG9saWNpZXMoZXZlbnQsIGNsaWVudCk6XG4gICAgcHJvcHMgPSBldmVudFsnUmVzb3VyY2VQcm9wZXJ0aWVzJ11cbiAgICBlbmdpbmVfaWQgPSBwcm9wc1snUG9saWN5RW5naW5lSWQnXVxuICAgIHN0YXRlbWVudHMgPSBwcm9wcy5nZXQoJ1N0YXRlbWVudHMnLCBbXSlcbiAgICB2YWxpZGF0aW9uX21vZGUgPSBwcm9wcy5nZXQoJ1ZhbGlkYXRpb25Nb2RlJywgJ0ZBSUxfT05fQU5ZX0ZJTkRJTkdTJylcbiAgICByZXF1ZXN0X3R5cGUgPSBldmVudFsnUmVxdWVzdFR5cGUnXVxuXG4gICAgaWYgcmVxdWVzdF90eXBlID09ICdEZWxldGUnOlxuICAgICAgICBfZGVsZXRlX3BvbGljaWVzKGNsaWVudCwgZW5naW5lX2lkKVxuICAgICAgICBzZW5kX2Nmbl9yZXNwb25zZShldmVudCwgJ1NVQ0NFU1MnKVxuICAgICAgICByZXR1cm5cblxuICAgICMgUmVjb25jaWxlOiByZW1vdmUgYW55IGV4aXN0aW5nIHBvbGljaWVzIGZpcnN0IHNvIENyZWF0ZSBBTkQgVXBkYXRlIGJvdGhcbiAgICAjIGNvbnZlcmdlIHRvIGV4YWN0bHkgdGhlIGRlc2lyZWQgc3RhdGVtZW50IHNldCAoYW5kIGNsZWFuIHVwIGFueSBwcmlvclxuICAgICMgZmFpbGVkL3Byb2JlIHBvbGljaWVzKSB3aXRob3V0IG5hbWUtY29uZmxpY3QgZXJyb3JzLlxuICAgIF9kZWxldGVfcG9saWNpZXMoY2xpZW50LCBlbmdpbmVfaWQpXG5cbiAgICBjcmVhdGVkID0gW11cbiAgICBmb3Igc3RtdCBpbiBzdGF0ZW1lbnRzOlxuICAgICAgICBwbmFtZSA9IHN0bXRbJ05hbWUnXVxuICAgICAgICByZXNwID0gY2xpZW50LmNyZWF0ZV9wb2xpY3koXG4gICAgICAgICAgICBwb2xpY3lFbmdpbmVJZD1lbmdpbmVfaWQsXG4gICAgICAgICAgICBuYW1lPXBuYW1lLFxuICAgICAgICAgICAgZGVzY3JpcHRpb249c3RtdC5nZXQoJ0Rlc2NyaXB0aW9uJywgJycpLFxuICAgICAgICAgICAgdmFsaWRhdGlvbk1vZGU9dmFsaWRhdGlvbl9tb2RlLFxuICAgICAgICAgICAgIyBlbmZvcmNlbWVudE1vZGUgaXMgb21pdHRlZDogaXQgaXMgbm90IHByZXNlbnQgaW4gdGhlIExhbWJkYVxuICAgICAgICAgICAgIyBydW50aW1lJ3MgYnVuZGxlZCBib3RvMyBtb2RlbCBmb3IgY3JlYXRlX3BvbGljeSBhbmQgZGVmYXVsdHNcbiAgICAgICAgICAgICMgdG8gQUNUSVZFIHNlcnZpY2Utc2lkZSAod2hpY2ggaXMgdGhlIGVuZm9yY2luZyBiZWhhdmlvciB3ZVxuICAgICAgICAgICAgIyB3YW50OyB0aGUgZ2F0ZXdheSBQb2xpY3lFbmdpbmVDb25maWd1cmF0aW9uIGlzIGFsc28gRU5GT1JDRSkuXG4gICAgICAgICAgICBkZWZpbml0aW9uPXsnY2VkYXInOiB7J3N0YXRlbWVudCc6IHN0bXRbJ1N0YXRlbWVudCddfX0sXG4gICAgICAgICAgICBjbGllbnRUb2tlbj1fY2xpZW50X3Rva2VuKGZcIntlbmdpbmVfaWR9e3BuYW1lfXtldmVudC5nZXQoJ1JlcXVlc3RJZCcsICcnKX1cIiksXG4gICAgICAgIClcbiAgICAgICAgcG9saWN5X2lkID0gcmVzcC5nZXQoJ3BvbGljeUlkJywgcG5hbWUpXG4gICAgICAgICMgQmxvY2sgdW50aWwgdGhlIHBvbGljeSB2YWxpZGF0ZXMgQUNUSVZFOyByYWlzZXMgb24gQ1JFQVRFX0ZBSUxFRC5cbiAgICAgICAgX3dhaXRfcG9saWN5X2FjdGl2ZShjbGllbnQsIGVuZ2luZV9pZCwgcG9saWN5X2lkKVxuICAgICAgICBjcmVhdGVkLmFwcGVuZChwb2xpY3lfaWQpXG5cbiAgICBzZW5kX2Nmbl9yZXNwb25zZShldmVudCwgJ1NVQ0NFU1MnLCBkYXRhPXtcbiAgICAgICAgJ1BvbGljeUlkcyc6ICcsJy5qb2luKGNyZWF0ZWQpLFxuICAgIH0sIHBoeXNpY2FsX2lkPWYne2VuZ2luZV9pZH0tcG9saWNpZXMnKVxuXG5cbmRlZiBoYW5kbGVyKGV2ZW50LCBjb250ZXh0KTpcbiAgICBsb2dnZXIuaW5mbyhmJ0V2ZW50OiB7anNvbi5kdW1wcyhldmVudCl9JylcbiAgICBwcm9wcyA9IGV2ZW50WydSZXNvdXJjZVByb3BlcnRpZXMnXVxuICAgIG9wZXJhdGlvbiA9IHByb3BzLmdldCgnT3BlcmF0aW9uJywgJ0VOR0lORScpXG4gICAgcmVnaW9uID0gcHJvcHMuZ2V0KCdSZWdpb24nKSBvciBvcy5lbnZpcm9uLmdldCgnQVdTX1JFR0lPTicpXG4gICAgY2xpZW50ID0gYm90bzMuY2xpZW50KCdiZWRyb2NrLWFnZW50Y29yZS1jb250cm9sJywgcmVnaW9uX25hbWU9cmVnaW9uKVxuICAgIHRyeTpcbiAgICAgICAgaWYgb3BlcmF0aW9uID09ICdFTkdJTkUnOlxuICAgICAgICAgICAgaGFuZGxlX2VuZ2luZShldmVudCwgY2xpZW50KVxuICAgICAgICBlbGlmIG9wZXJhdGlvbiA9PSAnUE9MSUNJRVMnOlxuICAgICAgICAgICAgaGFuZGxlX3BvbGljaWVzKGV2ZW50LCBjbGllbnQpXG4gICAgICAgIGVsc2U6XG4gICAgICAgICAgICBzZW5kX2Nmbl9yZXNwb25zZShldmVudCwgJ0ZBSUxFRCcsIHJlYXNvbj1mJ1Vua25vd24gb3BlcmF0aW9uIHtvcGVyYXRpb259JylcbiAgICBleGNlcHQgRXhjZXB0aW9uIGFzIGU6XG4gICAgICAgIGxvZ2dlci5lcnJvcihmJ3tvcGVyYXRpb259IGZhaWxlZDoge2V9JylcbiAgICAgICAgIyBPbiBEZWxldGUgd2UgbmV2ZXIgd2FudCB0byBibG9jayBzdGFjayB0ZWFyZG93bi5cbiAgICAgICAgaWYgZXZlbnRbJ1JlcXVlc3RUeXBlJ10gPT0gJ0RlbGV0ZSc6XG4gICAgICAgICAgICBzZW5kX2Nmbl9yZXNwb25zZShldmVudCwgJ1NVQ0NFU1MnKVxuICAgICAgICBlbHNlOlxuICAgICAgICAgICAgc2VuZF9jZm5fcmVzcG9uc2UoZXZlbnQsICdGQUlMRUQnLCByZWFzb249c3RyKGUpKVxuYCksXG4gICAgfSk7XG5cbiAgICAvLyBXaWxkY2FyZCByZXNvdXJjZSBpcyBSRVFVSVJFRCBhbmQgY2Fubm90IGJlIHNjb3BlZCBhdCBwb2xpY3ktZGVmaW5pdGlvblxuICAgIC8vIHRpbWU6IHRoaXMgY3VzdG9tIHJlc291cmNlIENSRUFURVMgdGhlIHBvbGljeSBlbmdpbmUgYW5kIGl0cyBwb2xpY2llcywgc29cbiAgICAvLyB0aGVpciBBUk5zIGRvIG5vdCBleGlzdCB5ZXQsIGFuZCB0aGUgTGlzdCogYWN0aW9ucyBhcmUgYWNjb3VudC1sZXZlbCBieVxuICAgIC8vIGRlZmluaXRpb24gKHRoZXkgZW51bWVyYXRlIGFsbCBlbmdpbmVzL3BvbGljaWVzIGFuZCBhY2NlcHQgbm8gcmVzb3VyY2VcbiAgICAvLyBjb25zdHJhaW50KS4gVGhlIGdhdGV3YXktdGFyZ2V0aW5nIGFjdGlvbnMgKEludm9rZUdhdGV3YXkvR2V0R2F0ZXdheS9cbiAgICAvLyBMaXN0L0dldEdhdGV3YXlUYXJnZXQpIGFyZSB1c2VkIGF0IGNyZWF0ZSB0aW1lIHRvIHZhbGlkYXRlIGVhY2ggQ2VkYXJcbiAgICAvLyBwb2xpY3kgYWdhaW5zdCB0aGUgbGl2ZSBnYXRld2F5IHRvb2wgc2NoZW1hLiBUaGUgYmxhc3QgcmFkaXVzIGlzIGxpbWl0ZWRcbiAgICAvLyB0byB0aGUgYmVkcm9jay1hZ2VudGNvcmUgUG9saWN5L0dhdGV3YXkgY29udHJvbCBwbGFuZSwgYW5kIHRoZSBmdW5jdGlvblxuICAgIC8vIHJ1bnMgb25seSBhcyBhIENsb3VkRm9ybWF0aW9uIGN1c3RvbSByZXNvdXJjZSBkdXJpbmcgc3RhY2sgZGVwbG95L2RlbGV0ZS5cbiAgICAvLyAoVGhlIGdhdGV3YXkgKnNlcnZpY2UqIHJvbGUncyBBdXRob3JpemVBY3Rpb24gZ3JhbnQgSVMgc2NvcGVkIHRvIHRoZVxuICAgIC8vIHNwZWNpZmljIHBvbGljeS1lbmdpbmUgYW5kIGdhdGV3YXkgQVJOcyDigJQgc2VlIFBvbGljeUVuZ2luZUF1dGhvcml6YXRpb24uKVxuICAgIHBvbGljeUVuZ2luZUZuLmFkZFRvUm9sZVBvbGljeShuZXcgaWFtLlBvbGljeVN0YXRlbWVudCh7XG4gICAgICBzaWQ6ICdBZ2VudENvcmVQb2xpY3lFbmdpbmVNYW5hZ2VtZW50JyxcbiAgICAgIGVmZmVjdDogaWFtLkVmZmVjdC5BTExPVyxcbiAgICAgIGFjdGlvbnM6IFtcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkNyZWF0ZVBvbGljeUVuZ2luZScsXG4gICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpEZWxldGVQb2xpY3lFbmdpbmUnLFxuICAgICAgICAnYmVkcm9jay1hZ2VudGNvcmU6R2V0UG9saWN5RW5naW5lJyxcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkxpc3RQb2xpY3lFbmdpbmVzJyxcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkNyZWF0ZVBvbGljeScsXG4gICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpEZWxldGVQb2xpY3knLFxuICAgICAgICAnYmVkcm9jay1hZ2VudGNvcmU6R2V0UG9saWN5JyxcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkxpc3RQb2xpY2llcycsXG4gICAgICAgIC8vIENyZWF0ZVBvbGljeSBiaW5kcy92YWxpZGF0ZXMgZWFjaCBDZWRhciBwb2xpY3kgYWdhaW5zdCB0aGUgdGFyZ2V0XG4gICAgICAgIC8vIEdhdGV3YXkncyB0b29scywgd2hpY2ggcmVxdWlyZXMgcmVhZGluZyB0aGUgZ2F0ZXdheSBhbmQgaXRzIHRhcmdldHMsXG4gICAgICAgIC8vIG1hbmFnaW5nIHRoZSBnYXRld2F5J3MgcmVzb3VyY2Utc2NvcGVkIHBvbGljeSwgYW5kIGludm9raW5nIHRoZVxuICAgICAgICAvLyBnYXRld2F5IHRvIHZhbGlkYXRlIHRoZSBhY3Rpb25zIHJlZmVyZW5jZWQgYnkgdGhlIHBvbGljeS5cbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOk1hbmFnZVJlc291cmNlU2NvcGVkUG9saWN5JyxcbiAgICAgICAgJ2JlZHJvY2stYWdlbnRjb3JlOkludm9rZUdhdGV3YXknLFxuICAgICAgICAnYmVkcm9jay1hZ2VudGNvcmU6R2V0R2F0ZXdheScsXG4gICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpMaXN0R2F0ZXdheVRhcmdldHMnLFxuICAgICAgICAnYmVkcm9jay1hZ2VudGNvcmU6R2V0R2F0ZXdheVRhcmdldCcsXG4gICAgICBdLFxuICAgICAgcmVzb3VyY2VzOiBbJyonXSxcbiAgICB9KSk7XG5cbiAgICAvLyBBZ2VudENvcmUgUG9saWN5IHJlc291cmNlIG5hbWVzIChlbmdpbmUgKyBwb2xpY2llcykgbXVzdCBtYXRjaFxuICAgIC8vIF5bQS1aYS16XVtBLVphLXowLTlfXSokIOKAlCBsZXR0ZXJzL2RpZ2l0cy91bmRlcnNjb3JlcyBvbmx5LCBzdGFydGluZyB3aXRoXG4gICAgLy8gYSBsZXR0ZXIuIFNhbml0aXplIHRoZSBzdGFjayBuYW1lICh3aGljaCBtYXkgY29udGFpbiBoeXBoZW5zKSB0byBhIHZhbGlkXG4gICAgLy8gcHJlZml4IHNvIHRoZSBDcmVhdGVQb2xpY3lFbmdpbmUvQ3JlYXRlUG9saWN5IGNhbGxzIHZhbGlkYXRlLlxuICAgIGNvbnN0IHBvbGljeU5hbWVQcmVmaXggPSBgJHt0aGlzLnN0YWNrTmFtZX1gLnJlcGxhY2UoL1teQS1aYS16MC05X10vZywgJ18nKTtcblxuICAgIGNvbnN0IHBvbGljeUVuZ2luZSA9IG5ldyBjZGsuQ3VzdG9tUmVzb3VyY2UodGhpcywgJ1BvbGljeUVuZ2luZScsIHtcbiAgICAgIHNlcnZpY2VUb2tlbjogcG9saWN5RW5naW5lRm4uZnVuY3Rpb25Bcm4sXG4gICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgIE9wZXJhdGlvbjogJ0VOR0lORScsXG4gICAgICAgIEVuZ2luZU5hbWU6IGAke3BvbGljeU5hbWVQcmVmaXh9X3BvbGljeV9lbmdpbmVgLFxuICAgICAgICBEZXNjcmlwdGlvbjogJ0Nsb3VkT3BzIHJvbGUtYmFzZWQgdG9vbCBhdXRob3JpemF0aW9uIChDZWRhcikgZm9yIHRoZSBnYXRld2F5JyxcbiAgICAgICAgUmVnaW9uOiB0aGlzLnJlZ2lvbixcbiAgICAgIH0sXG4gICAgfSk7XG5cbiAgICBjb25zdCBwb2xpY3lFbmdpbmVBcm4gPSBwb2xpY3lFbmdpbmUuZ2V0QXR0U3RyaW5nKCdQb2xpY3lFbmdpbmVBcm4nKTtcbiAgICBjb25zdCBwb2xpY3lFbmdpbmVJZCA9IHBvbGljeUVuZ2luZS5nZXRBdHRTdHJpbmcoJ1BvbGljeUVuZ2luZUlkJyk7XG5cbiAgICAvLyBHYXRld2F5IEV4ZWN1dGlvbiBSb2xlIHBlcm1pc3Npb25zIGZvciBQb2xpY3kgaW4gQWdlbnRDb3JlLiBQZXIgdGhlXG4gICAgLy8gQWdlbnRDb3JlIFwiR2F0ZXdheSBhbmQgUG9saWN5IElBTSBQZXJtaXNzaW9uc1wiIGd1aWRlLCB0aGUgZXhlY3V0aW9uIHJvbGVcbiAgICAvLyByZXF1aXJlcyBleGFjdGx5OlxuICAgIC8vICAgKiBHZXRQb2xpY3lFbmdpbmUgb24gdGhlIHBvbGljeS1lbmdpbmUsIGFuZFxuICAgIC8vICAgKiBBdXRob3JpemVBY3Rpb24gKyBQYXJ0aWFsbHlBdXRob3JpemVBY3Rpb25zIG9uIEJPVEggdGhlIHBvbGljeS1lbmdpbmVcbiAgICAvLyAgICAgYW5kIHRoZSBnYXRld2F5LlxuICAgIC8vIFdpdGhvdXQgdGhlc2UgdGhlIEdhdGV3YXkgY2Fubm90IGV2YWx1YXRlIENlZGFyIHBvbGljaWVzIChhdHRhY2hpbmcgYVxuICAgIC8vIFBvbGljeSBFbmdpbmUgZmFpbHMsIGFuZCBhbGwgdG9vbCBpbnZvY2F0aW9ucyBkZWZhdWx0LWRlbnkpLlxuICAgIC8vIFRoZSBnYXRld2F5IEFSTiBpcyBnZW5lcmF0ZWQgYXQgY3JlYXRlIHRpbWUgKHJlZmVyZW5jaW5nIHRoaXMuZ2F0ZXdheUFyblxuICAgIC8vIGhlcmUgd291bGQgYmUgY2lyY3VsYXIpLCBzbyB0aGUgZ2F0ZXdheSByZXNvdXJjZSBpcyBzY29wZWQgdG8gdGhpc1xuICAgIC8vIGFjY291bnQvcmVnaW9uJ3MgZ2F0ZXdheSBuYW1lc3BhY2UuXG4gICAgY29uc3QgZ2F0ZXdheVJlc291cmNlV2lsZGNhcmQgPSBgYXJuOmF3czpiZWRyb2NrLWFnZW50Y29yZToke3RoaXMucmVnaW9ufToke3RoaXMuYWNjb3VudH06Z2F0ZXdheS8qYDtcblxuICAgIGdhdGV3YXlSb2xlLmFkZFRvUG9saWN5KG5ldyBpYW0uUG9saWN5U3RhdGVtZW50KHtcbiAgICAgIHNpZDogJ1BvbGljeUVuZ2luZUNvbmZpZ3VyYXRpb24nLFxuICAgICAgZWZmZWN0OiBpYW0uRWZmZWN0LkFMTE9XLFxuICAgICAgYWN0aW9uczogWydiZWRyb2NrLWFnZW50Y29yZTpHZXRQb2xpY3lFbmdpbmUnXSxcbiAgICAgIHJlc291cmNlczogW3BvbGljeUVuZ2luZUFybl0sXG4gICAgfSkpO1xuXG4gICAgZ2F0ZXdheVJvbGUuYWRkVG9Qb2xpY3kobmV3IGlhbS5Qb2xpY3lTdGF0ZW1lbnQoe1xuICAgICAgc2lkOiAnUG9saWN5RW5naW5lQXV0aG9yaXphdGlvbicsXG4gICAgICBlZmZlY3Q6IGlhbS5FZmZlY3QuQUxMT1csXG4gICAgICBhY3Rpb25zOiBbXG4gICAgICAgICdiZWRyb2NrLWFnZW50Y29yZTpBdXRob3JpemVBY3Rpb24nLFxuICAgICAgICAnYmVkcm9jay1hZ2VudGNvcmU6UGFydGlhbGx5QXV0aG9yaXplQWN0aW9ucycsXG4gICAgICBdLFxuICAgICAgcmVzb3VyY2VzOiBbcG9saWN5RW5naW5lQXJuLCBnYXRld2F5UmVzb3VyY2VXaWxkY2FyZF0sXG4gICAgfSkpO1xuXG4gICAgLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuICAgIC8vIERlbnktYXVkaXQgUkVRVUVTVCBpbnRlcmNlcHRvciAoTGFtYmRhKVxuICAgIC8vXG4gICAgLy8gRW1pdHMgZXhhY3RseSBvbmUgc3RydWN0dXJlZCBDbG91ZFdhdGNoIHJlY29yZCBvbiBhIGRlbnkgVG9vbF9JbnZvY2F0aW9uXG4gICAgLy8gKEpXVCBgc3ViYCwgcmVxdWVzdGVkIFRvb2xfQ2F0ZWdvcnksIGBkZW55YCwgdGltZXN0YW1wKSDigJQgbmV2ZXIgdGhlIHRva2VuXG4gICAgLy8gb3IgdG9vbCBhcmdzL3Jlc3VsdHMgKFJlcSA4LjMpLiBJdCBpcyBBVURJVC1PTkxZOiBpdCByZS1kZXJpdmVzIHRoZVxuICAgIC8vIGRlY2lzaW9uIHdpdGggdGhlIHNhbWUgYXV0aG9yaXRhdGl2ZSByb2xlLT5jYXRlZ29yeSBtb2RlbCBhbmQgQUxXQVlTXG4gICAgLy8gZm9yd2FyZHMgdGhlIHJlcXVlc3QgdW5jaGFuZ2VkLCBzbyB0aGUgQ2VkYXIgUG9saWN5IGVuZ2luZSBhYm92ZSByZW1haW5zXG4gICAgLy8gdGhlIGF1dGhvcml0YXRpdmUgYXV0aG9yaXplci4gQW55IGF1ZGl0IGZhaWx1cmUgaXMgc3dhbGxvd2VkIGluc2lkZSB0aGVcbiAgICAvLyBoYW5kbGVyIGFuZCB0aGUgcmVxdWVzdCBpcyBzdGlsbCBmb3J3YXJkZWQgdW5jaGFuZ2VkLCBzbyBhbiBhdWRpdCBmYWlsdXJlXG4gICAgLy8gY2FuIG5ldmVyIHN1cHByZXNzIHRoZSBhdXRob3JpemF0aW9uIGVycm9yIHJldHVybmVkIHRvIHRoZSBjYWxsZXJcbiAgICAvLyAoUmVxIDguNCkuXG4gICAgLy9cbiAgICAvLyBWZXJpZmllZCBhZ2FpbnN0IHRoZSBBZ2VudENvcmUgZG9jczpcbiAgICAvLyAgICogYEFXUzo6QmVkcm9ja0FnZW50Q29yZTo6R2F0ZXdheWAgZXhwb3NlcyBgSW50ZXJjZXB0b3JDb25maWd1cmF0aW9uc2BcbiAgICAvLyAgICAgKGFycmF5LCAx4oCTMikuIEVhY2ggZW50cnkgaGFzIGBJbnRlcmNlcHRpb25Qb2ludHNgIChSRVFVRVNUL1JFU1BPTlNFKSxcbiAgICAvLyAgICAgYEludGVyY2VwdG9yLkxhbWJkYS5Bcm5gLCBhbmQgYElucHV0Q29uZmlndXJhdGlvbi5QYXNzUmVxdWVzdEhlYWRlcnNgLlxuICAgIC8vICAgKiBUaGUgSldUIGBzdWJgL2Byb2xlYCBhcmUgb25seSBhdmFpbGFibGUgdG8gdGhlIGludGVyY2VwdG9yIHZpYSB0aGVcbiAgICAvLyAgICAgYEF1dGhvcml6YXRpb25gIGhlYWRlciwgZGVsaXZlcmVkIG9ubHkgd2hlbiBgUGFzc1JlcXVlc3RIZWFkZXJzYCBpc1xuICAgIC8vICAgICB0cnVlLiBUaGUgR2F0ZXdheSB2ZXJpZmllcyB0aGUgSldUIGJlZm9yZSBpbnZva2luZyB0aGUgaW50ZXJjZXB0b3I7XG4gICAgLy8gICAgIHRoZSBoYW5kbGVyIGRlY29kZXMgKGRvZXMgbm90IHZlcmlmeSkgaXQgc29sZWx5IHRvIHJlYWQgYHN1YmAvYHJvbGVgXG4gICAgLy8gICAgIGFuZCBuZXZlciBsb2dzIHRoZSB0b2tlbi5cbiAgICAvLyAgICogTmF0aXZlIHNlcnZpY2Ugc3BhbnMgY29tcGxlbWVudCwgYnV0IGRvIG5vdCBkdXBsaWNhdGUsIHRoZSBjYW5vbmljYWxcbiAgICAvLyAgICAgZm91ci1maWVsZCBkZW55LWF1ZGl0IHJlY29yZC4gRG8gbm90IGVuYWJsZSBwYXlsb2FkLWJlYXJpbmcgYXBwbGljYXRpb24gbG9ncy5cbiAgICAvLyBTZWUgY2RrL2xhbWJkYS9kZW55LWF1ZGl0LWludGVyY2VwdG9yL1JFQURNRS5tZCBmb3IgdGhlIGZ1bGwgcmVzZWFyY2ggbG9nLlxuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cblxuICAgIC8vIERlZGljYXRlZCBsb2cgZ3JvdXAgc28gdGhlIHN0cnVjdHVyZWQgZGVueS1hdWRpdCByZWNvcmRzIGhhdmUgYW4gZXhwbGljaXQsXG4gICAgLy8gcmV0YWluZWQgQ2xvdWRXYXRjaCBkZXN0aW5hdGlvbiAocmF0aGVyIHRoYW4gcmVseWluZyBvbiB0aGUgaW1wbGljaXRcbiAgICAvLyBMYW1iZGEgbG9nIGdyb3VwKS5cbiAgICBjb25zdCBkZW55QXVkaXRMb2dHcm91cCA9IG5ldyBsb2dzLkxvZ0dyb3VwKHRoaXMsICdEZW55QXVkaXRJbnRlcmNlcHRvckxvZ0dyb3VwJywge1xuICAgICAgcmV0ZW50aW9uOiBsb2dzLlJldGVudGlvbkRheXMuT05FX1lFQVIsXG4gICAgICByZW1vdmFsUG9saWN5OiBjZGsuUmVtb3ZhbFBvbGljeS5ERVNUUk9ZLFxuICAgIH0pO1xuXG4gICAgY29uc3QgZGVueUF1ZGl0SW50ZXJjZXB0b3JGbiA9IG5ldyBsYW1iZGEuRnVuY3Rpb24odGhpcywgJ0RlbnlBdWRpdEludGVyY2VwdG9yRnVuY3Rpb24nLCB7XG4gICAgICBydW50aW1lOiBsYW1iZGEuUnVudGltZS5QWVRIT05fM18xMixcbiAgICAgIGhhbmRsZXI6ICdoYW5kbGVyLmhhbmRsZXInLFxuICAgICAgY29kZTogbGFtYmRhLkNvZGUuZnJvbUFzc2V0KHBhdGguam9pbihfX2Rpcm5hbWUsICcuLi9sYW1iZGEvZGVueS1hdWRpdC1pbnRlcmNlcHRvcicpKSxcbiAgICAgIGRlc2NyaXB0aW9uOiAnRGVueS1hdWRpdCBSRVFVRVNUIGludGVyY2VwdG9yIGZvciB0aGUgQ2xvdWRPcHMgR2F0ZXdheSAoc3RydWN0dXJlZCBkZW55IHJlY29yZHMpLicsXG4gICAgICBtZW1vcnlTaXplOiAxMjgsXG4gICAgICB0aW1lb3V0OiBjZGsuRHVyYXRpb24uc2Vjb25kcygxMCksXG4gICAgICBsb2dHcm91cDogZGVueUF1ZGl0TG9nR3JvdXAsXG4gICAgfSk7XG5cbiAgICAvLyBUaGUgR2F0ZXdheSBzZXJ2aWNlIHJvbGUgaW52b2tlcyB0aGUgaW50ZXJjZXB0b3IuIFNjb3BlIHRoZSBncmFudCB0byB0aGlzXG4gICAgLy8gZnVuY3Rpb24gb25seSAoaW50ZXJjZXB0b3Igc2VjdXJpdHkgYmVzdCBwcmFjdGljZSDigJQgbmV2ZXIgYSB3aWxkY2FyZCkuXG4gICAgZGVueUF1ZGl0SW50ZXJjZXB0b3JGbi5ncmFudEludm9rZShnYXRld2F5Um9sZSk7XG5cbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG4gICAgLy8gRGlzY292ZXJ5LWZpbHRlciBSRVNQT05TRSBpbnRlcmNlcHRvciAoTGFtYmRhKVxuICAgIC8vXG4gICAgLy8gRmlsdGVycyB0aGUgYHRvb2xzL2xpc3RgIERpc2NvdmVyeV9SZXNwb25zZSBkb3duIHRvIHRoZSBjYWxsZXIncyBhbGxvd2VkXG4gICAgLy8gY2F0ZWdvcmllcyBiZWZvcmUgdGhlIEdhdGV3YXkgcmV0dXJucyBpdCwgc28gYSBOb25BZG1pbiB1c2VyIGNhbm5vdFxuICAgIC8vIGVudW1lcmF0ZSB0aGUgbmFtZXMvZGVzY3JpcHRpb25zL2lucHV0IHNjaGVtYXMgb2YgdG9vbHMgdGhleSBjYW5ub3RcbiAgICAvLyBpbnZva2UuIEl0IGlzIGEgRElTVElOQ1QsIGluZGVwZW5kZW50bHkgcmVhc29uZWQgaW50ZXJjZXB0b3IgZnJvbSB0aGVcbiAgICAvLyBkZW55LWF1ZGl0IFJFUVVFU1QgaW50ZXJjZXB0b3IgYWJvdmU6IGl0IHRyYW5zZm9ybXMgb25seSBgdG9vbHMvbGlzdGBcbiAgICAvLyByZXNwb25zZXMsIG5ldmVyIGF1ZGl0cyBvciBlbmZvcmNlcyBpbnZvY2F0aW9uLCByZXVzZXMgdGhlIGF1dGhvcml0YXRpdmVcbiAgICAvLyByb2xlLT5jYXRlZ29yeSBtb2RlbCAodmVuZG9yZWQgYnl0ZS1mb3ItYnl0ZSksIGFuZCBmYWlscyBjbG9zZWQgKHJldHVybnNcbiAgICAvLyBhbiBlbXB0eSB0b29sIGxpc3QpIG9uIGFueSBlcnJvciDigJQgbmV2ZXIgdGhlIHVuZmlsdGVyZWQgY2F0YWxvZy4gSXRcbiAgICAvLyBkZWNvZGVzIChkb2VzIG5vdCB2ZXJpZnkpIHRoZSBhbHJlYWR5LXZlcmlmaWVkIEF1dGhvcml6YXRpb24gSldUIHNvbGVseVxuICAgIC8vIHRvIHJlYWQgYHN1YmAvYHJvbGVgIGFuZCBuZXZlciBsb2dzIHRoZSB0b2tlbi5cbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5cbiAgICAvLyBEZWRpY2F0ZWQsIHJldGFpbmVkIGxvZyBncm91cCDigJQgbWlycm9ycyBEZW55QXVkaXRJbnRlcmNlcHRvckxvZ0dyb3VwLlxuICAgIGNvbnN0IGRpc2NvdmVyeUZpbHRlckxvZ0dyb3VwID0gbmV3IGxvZ3MuTG9nR3JvdXAodGhpcywgJ0Rpc2NvdmVyeUZpbHRlckludGVyY2VwdG9yTG9nR3JvdXAnLCB7XG4gICAgICByZXRlbnRpb246IGxvZ3MuUmV0ZW50aW9uRGF5cy5PTkVfWUVBUixcbiAgICAgIHJlbW92YWxQb2xpY3k6IGNkay5SZW1vdmFsUG9saWN5LkRFU1RST1ksXG4gICAgfSk7XG5cbiAgICBjb25zdCBkaXNjb3ZlcnlGaWx0ZXJJbnRlcmNlcHRvckZuID0gbmV3IGxhbWJkYS5GdW5jdGlvbih0aGlzLCAnRGlzY292ZXJ5RmlsdGVySW50ZXJjZXB0b3JGdW5jdGlvbicsIHtcbiAgICAgIHJ1bnRpbWU6IGxhbWJkYS5SdW50aW1lLlBZVEhPTl8zXzEyLFxuICAgICAgaGFuZGxlcjogJ2hhbmRsZXIuaGFuZGxlcicsXG4gICAgICBjb2RlOiBsYW1iZGEuQ29kZS5mcm9tQXNzZXQocGF0aC5qb2luKF9fZGlybmFtZSwgJy4uL2xhbWJkYS9kaXNjb3ZlcnktZmlsdGVyLWludGVyY2VwdG9yJykpLFxuICAgICAgZGVzY3JpcHRpb246ICdSb2xlLWZpbHRlcmVkIHRvb2wgZGlzY292ZXJ5IFJFU1BPTlNFIGludGVyY2VwdG9yIGZvciB0aGUgQ2xvdWRPcHMgR2F0ZXdheS4nLFxuICAgICAgbWVtb3J5U2l6ZTogMTI4LFxuICAgICAgdGltZW91dDogY2RrLkR1cmF0aW9uLnNlY29uZHMoMTApLFxuICAgICAgbG9nR3JvdXA6IGRpc2NvdmVyeUZpbHRlckxvZ0dyb3VwLFxuICAgIH0pO1xuXG4gICAgLy8gVGhlIEdhdGV3YXkgc2VydmljZSByb2xlIGludm9rZXMgdGhlIGludGVyY2VwdG9yLiBTY29wZSB0aGUgZ3JhbnQgdG8gdGhpc1xuICAgIC8vIGZ1bmN0aW9uIG9ubHkgKGludGVyY2VwdG9yIHNlY3VyaXR5IGJlc3QgcHJhY3RpY2Ug4oCUIG5ldmVyIGEgd2lsZGNhcmQpLlxuICAgIGRpc2NvdmVyeUZpbHRlckludGVyY2VwdG9yRm4uZ3JhbnRJbnZva2UoZ2F0ZXdheVJvbGUpO1xuXG4gICAgLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuICAgIC8vIEdhdGV3YXkgKENVU1RPTV9KV1QgYXV0aCDigJQgdmVyaWZpZXMgcGVyLXVzZXIgQ29nbml0byB0b2tlbnMgc28gdGhlXG4gICAgLy8gcm9sZSBjbGFpbSByZWFjaGVzIEFnZW50Q29yZSBQb2xpY3kgZm9yIGZpbmUtZ3JhaW5lZCBhdXRob3JpemF0aW9uKVxuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cblxuICAgIGNvbnN0IGdhdGV3YXkgPSBuZXcgY2RrLkNmblJlc291cmNlKHRoaXMsICdNY3BHYXRld2F5Jywge1xuICAgICAgdHlwZTogJ0FXUzo6QmVkcm9ja0FnZW50Q29yZTo6R2F0ZXdheScsXG4gICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgIE5hbWU6ICdjbG91ZG9wcy1nYXRld2F5JyxcbiAgICAgICAgRGVzY3JpcHRpb246ICdDbG91ZE9wcyBHYXRld2F5IGZvciBiaWxsaW5nIGFuZCBwcmljaW5nIE1DUCB0b29scyAoSldUIGF1dGgpJyxcbiAgICAgICAgUHJvdG9jb2xUeXBlOiAnTUNQJyxcbiAgICAgICAgQXV0aG9yaXplclR5cGU6ICdDVVNUT01fSldUJyxcbiAgICAgICAgQXV0aG9yaXplckNvbmZpZ3VyYXRpb246IHtcbiAgICAgICAgICBDdXN0b21KV1RBdXRob3JpemVyOiB7XG4gICAgICAgICAgICBEaXNjb3ZlcnlVcmw6IGBodHRwczovL2NvZ25pdG8taWRwLiR7dGhpcy5yZWdpb259LmFtYXpvbmF3cy5jb20vJHtwcm9wcy5hdXRoVXNlclBvb2xJZH0vLndlbGwta25vd24vb3BlbmlkLWNvbmZpZ3VyYXRpb25gLFxuICAgICAgICAgICAgLy8gVGhlIEZyb250RW5kIGZvcndhcmRzIHRoZSBDb2duaXRvIEFDQ0VTUyB0b2tlbiwgd2hpY2ggY2Fycmllc1xuICAgICAgICAgICAgLy8gYGNsaWVudF9pZGAgKG5vdCBhbiBgYXVkYCBjbGFpbSDigJQgb25seSBJRCB0b2tlbnMgaGF2ZSBgYXVkYCkuXG4gICAgICAgICAgICAvLyBUaGUgSldUIGF1dGhvcml6ZXIgbXVzdCB0aGVyZWZvcmUgbWF0Y2ggb24gQWxsb3dlZENsaWVudHNcbiAgICAgICAgICAgIC8vIChjbGllbnRfaWQpIHJhdGhlciB0aGFuIEFsbG93ZWRBdWRpZW5jZSwgb3IgdmFsaWRhdGlvbiA0MDNzLlxuICAgICAgICAgICAgQWxsb3dlZENsaWVudHM6IFtwcm9wcy5hdXRoVXNlclBvb2xDbGllbnRJZF0sXG4gICAgICAgICAgfSxcbiAgICAgICAgfSxcbiAgICAgICAgUHJvdG9jb2xDb25maWd1cmF0aW9uOiB7XG4gICAgICAgICAgTWNwOiB7XG4gICAgICAgICAgICBJbnN0cnVjdGlvbnM6ICdDbG91ZE9wcyBnYXRld2F5IGZvciBiaWxsaW5nLCBwcmljaW5nLCBDbG91ZFdhdGNoLCBDbG91ZFRyYWlsLCBhbmQgaW52ZW50b3J5IE1DUCB0b29scycsXG4gICAgICAgICAgICBTZWFyY2hUeXBlOiAnU0VNQU5USUMnLFxuICAgICAgICAgICAgU3VwcG9ydGVkVmVyc2lvbnM6IFsnMjAyNS0wMy0yNiddLFxuICAgICAgICAgIH0sXG4gICAgICAgIH0sXG4gICAgICAgIC8vIEFzc29jaWF0ZSB0aGUgQ2VkYXIgcG9saWN5IGVuZ2luZS4gRU5GT1JDRSBtYWtlcyB0aGUgZW5naW5lIGRlbnlcbiAgICAgICAgLy8gZGlzYWxsb3dlZCB0b29sIGRpc2NvdmVyeS9pbnZvY2F0aW9uOyBMT0dfT05MWSB3b3VsZCBvbmx5IHRyYWNlLlxuICAgICAgICBQb2xpY3lFbmdpbmVDb25maWd1cmF0aW9uOiB7XG4gICAgICAgICAgQXJuOiBwb2xpY3lFbmdpbmVBcm4sXG4gICAgICAgICAgTW9kZTogJ0VORk9SQ0UnLFxuICAgICAgICB9LFxuICAgICAgICAvLyBSZWdpc3RlciB0aGUgZGVueS1hdWRpdCBSRVFVRVNUIGludGVyY2VwdG9yLiBQYXNzUmVxdWVzdEhlYWRlcnM9dHJ1ZVxuICAgICAgICAvLyBpcyByZXF1aXJlZCBzbyB0aGUgaW50ZXJjZXB0b3IgY2FuIHJlYWQgdGhlIChhbHJlYWR5LXZlcmlmaWVkKVxuICAgICAgICAvLyBBdXRob3JpemF0aW9uIGhlYWRlciB0byByZWNvdmVyIHRoZSBKV1QgYHN1YmAvYHJvbGVgIGZvciB0aGUgYXVkaXRcbiAgICAgICAgLy8gcmVjb3JkOyB0aGUgaGFuZGxlciBuZXZlciBsb2dzIHRoZSB0b2tlbi4gVGhlIGludGVyY2VwdG9yIGlzXG4gICAgICAgIC8vIGF1ZGl0LW9ubHkgYW5kIGZvcndhcmRzIGV2ZXJ5IHJlcXVlc3QgdW5jaGFuZ2VkLlxuICAgICAgICBJbnRlcmNlcHRvckNvbmZpZ3VyYXRpb25zOiBbXG4gICAgICAgICAge1xuICAgICAgICAgICAgSW50ZXJjZXB0aW9uUG9pbnRzOiBbJ1JFUVVFU1QnXSxcbiAgICAgICAgICAgIEludGVyY2VwdG9yOiB7XG4gICAgICAgICAgICAgIExhbWJkYToge1xuICAgICAgICAgICAgICAgIEFybjogZGVueUF1ZGl0SW50ZXJjZXB0b3JGbi5mdW5jdGlvbkFybixcbiAgICAgICAgICAgICAgfSxcbiAgICAgICAgICAgIH0sXG4gICAgICAgICAgICBJbnB1dENvbmZpZ3VyYXRpb246IHtcbiAgICAgICAgICAgICAgUGFzc1JlcXVlc3RIZWFkZXJzOiB0cnVlLFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICB9LFxuICAgICAgICAgIC8vIFJlZ2lzdGVyIHRoZSBkaXNjb3ZlcnktZmlsdGVyIFJFU1BPTlNFIGludGVyY2VwdG9yLlxuICAgICAgICAgIC8vIFBhc3NSZXF1ZXN0SGVhZGVycz10cnVlIHNvIGl0IGNhbiByZWFkIHRoZSAoYWxyZWFkeS12ZXJpZmllZClcbiAgICAgICAgICAvLyBBdXRob3JpemF0aW9uIGhlYWRlciB0byByZWNvdmVyIHRoZSBKV1QgYHJvbGVgIGZvciBmaWx0ZXJpbmc7XG4gICAgICAgICAgLy8gdGhlIGhhbmRsZXIgbmV2ZXIgbG9ncyB0aGUgdG9rZW4uIEl0IHRyYW5zZm9ybXMgb25seSBgdG9vbHMvbGlzdGBcbiAgICAgICAgICAvLyBkaXNjb3ZlcnkgcmVzcG9uc2VzIGFuZCBmYWlscyBjbG9zZWQgdG8gYW4gZW1wdHkgdG9vbCBsaXN0LlxuICAgICAgICAgIHtcbiAgICAgICAgICAgIEludGVyY2VwdGlvblBvaW50czogWydSRVNQT05TRSddLFxuICAgICAgICAgICAgSW50ZXJjZXB0b3I6IHtcbiAgICAgICAgICAgICAgTGFtYmRhOiB7XG4gICAgICAgICAgICAgICAgQXJuOiBkaXNjb3ZlcnlGaWx0ZXJJbnRlcmNlcHRvckZuLmZ1bmN0aW9uQXJuLFxuICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICAgIElucHV0Q29uZmlndXJhdGlvbjoge1xuICAgICAgICAgICAgICBQYXNzUmVxdWVzdEhlYWRlcnM6IHRydWUsXG4gICAgICAgICAgICB9LFxuICAgICAgICAgIH0sXG4gICAgICAgIF0sXG4gICAgICAgIFJvbGVBcm46IGdhdGV3YXlSb2xlLnJvbGVBcm4sXG4gICAgICB9LFxuICAgIH0pO1xuICAgIGdhdGV3YXkubm9kZS5hZGREZXBlbmRlbmN5KGRlbnlBdWRpdEludGVyY2VwdG9yRm4pO1xuICAgIGdhdGV3YXkubm9kZS5hZGREZXBlbmRlbmN5KGRpc2NvdmVyeUZpbHRlckludGVyY2VwdG9yRm4pO1xuICAgIGdhdGV3YXkubm9kZS5hZGREZXBlbmRlbmN5KG9hdXRoUHJvdmlkZXIpO1xuICAgIGdhdGV3YXkubm9kZS5hZGREZXBlbmRlbmN5KHBvbGljeUVuZ2luZSk7XG4gICAgLy8gVGhlIEdhdGV3YXkgY2FsbHMgR2V0UG9saWN5RW5naW5lIHVzaW5nIGl0cyBzZXJ2aWNlIHJvbGUgYXQgY3JlYXRlIHRpbWUsXG4gICAgLy8gc28gdGhlIHJvbGUncyBpbmxpbmUgcG9saWN5ICh3aGljaCBncmFudHMgYmVkcm9jay1hZ2VudGNvcmU6R2V0UG9saWN5RW5naW5lXG4gICAgLy8gYW5kIHRoZSBPQXV0aC90b2tlbi1leGNoYW5nZSBwZXJtaXNzaW9ucykgTVVTVCBiZSBhdHRhY2hlZCBiZWZvcmUgdGhlXG4gICAgLy8gR2F0ZXdheSBpcyBjcmVhdGVkLiBXaXRob3V0IHRoaXMgZGVwZW5kZW5jeSBDbG91ZEZvcm1hdGlvbiBtYXkgY3JlYXRlIHRoZVxuICAgIC8vIEdhdGV3YXkgY29uY3VycmVudGx5IHdpdGggdGhlIHJvbGUgcG9saWN5LCBjYXVzaW5nIGFuIGFjY2Vzcy1kZW5pZWQgZXJyb3IuXG4gICAgZ2F0ZXdheS5ub2RlLmFkZERlcGVuZGVuY3koZ2F0ZXdheVJvbGUpO1xuXG4gICAgdGhpcy5nYXRld2F5QXJuID0gZ2F0ZXdheS5nZXRBdHQoJ0dhdGV3YXlBcm4nKS50b1N0cmluZygpO1xuICAgIGNvbnN0IGdhdGV3YXlJZCA9IGdhdGV3YXkuZ2V0QXR0KCdHYXRld2F5SWRlbnRpZmllcicpLnRvU3RyaW5nKCk7XG4gICAgdGhpcy5nYXRld2F5VXJsID0gZ2F0ZXdheS5nZXRBdHQoJ0dhdGV3YXlVcmwnKS50b1N0cmluZygpO1xuXG4gICAgY29uc3QgdHJhY2VkUmVzb3VyY2VzOiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmc+ID0ge1xuICAgICAgR2F0ZXdheTogdGhpcy5nYXRld2F5QXJuLFxuICAgICAgR2F0ZXdheUlkZW50aXR5OiB3b3JrbG9hZElkZW50aXR5QXJuKHRoaXMsIHRoaXMuZ2F0ZXdheUFybiksXG4gICAgICBPQXV0aFByb3ZpZGVyOiBvYXV0aFByb3ZpZGVyQXJuLFxuICAgIH07XG4gICAgZm9yIChjb25zdCBbbmFtZSwgYXJuXSBvZiBPYmplY3QuZW50cmllcyh7XG4gICAgICBCaWxsaW5nOiBwcm9wcy5iaWxsaW5nTWNwUnVudGltZUFybixcbiAgICAgIFByaWNpbmc6IHByb3BzLnByaWNpbmdNY3BSdW50aW1lQXJuLFxuICAgICAgQ2xvdWRXYXRjaDogcHJvcHMuY2xvdWR3YXRjaE1jcFJ1bnRpbWVBcm4sXG4gICAgICBDbG91ZFRyYWlsOiBwcm9wcy5jbG91ZHRyYWlsTWNwUnVudGltZUFybixcbiAgICAgIEludmVudG9yeTogcHJvcHMuaW52ZW50b3J5TWNwUnVudGltZUFybixcbiAgICB9KSkge1xuICAgICAgdHJhY2VkUmVzb3VyY2VzW25hbWVdID0gYXJuO1xuICAgICAgdHJhY2VkUmVzb3VyY2VzW2Ake25hbWV9SWRlbnRpdHlgXSA9IHdvcmtsb2FkSWRlbnRpdHlBcm4odGhpcywgYXJuKTtcbiAgICB9XG4gICAgYWRkVHJhY2luZyh0aGlzLCB0cmFjZWRSZXNvdXJjZXMpO1xuXG4gICAgLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuICAgIC8vIEdhdGV3YXkgVGFyZ2V0cyAoTUNQIFNlcnZlciBlbmRwb2ludHMpXG4gICAgLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuXG4gICAgY29uc3QgYmlsbGluZ1RhcmdldCA9IG5ldyBjZGsuQ2ZuUmVzb3VyY2UodGhpcywgJ0JpbGxpbmdNY3BUYXJnZXQnLCB7XG4gICAgICB0eXBlOiAnQVdTOjpCZWRyb2NrQWdlbnRDb3JlOjpHYXRld2F5VGFyZ2V0JyxcbiAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgR2F0ZXdheUlkZW50aWZpZXI6IGdhdGV3YXlJZCxcbiAgICAgICAgTmFtZTogJ2JpbGxpbmdNY3AnLFxuICAgICAgICBEZXNjcmlwdGlvbjogJ0FXUyBMYWJzIEJpbGxpbmcgTUNQIFNlcnZlciBvbiBBZ2VudENvcmUgUnVudGltZScsXG4gICAgICAgIFRhcmdldENvbmZpZ3VyYXRpb246IHtcbiAgICAgICAgICBNY3A6IHsgTWNwU2VydmVyOiB7IEVuZHBvaW50OiBwcm9wcy5iaWxsaW5nTWNwUnVudGltZUVuZHBvaW50IH0gfSxcbiAgICAgICAgfSxcbiAgICAgICAgQ3JlZGVudGlhbFByb3ZpZGVyQ29uZmlndXJhdGlvbnM6IFt7XG4gICAgICAgICAgQ3JlZGVudGlhbFByb3ZpZGVyVHlwZTogJ09BVVRIJyxcbiAgICAgICAgICBDcmVkZW50aWFsUHJvdmlkZXI6IHtcbiAgICAgICAgICAgIE9hdXRoQ3JlZGVudGlhbFByb3ZpZGVyOiB7XG4gICAgICAgICAgICAgIFByb3ZpZGVyQXJuOiBvYXV0aFByb3ZpZGVyQXJuLFxuICAgICAgICAgICAgICBTY29wZXM6IFsnbWNwLXJ1bnRpbWUtc2VydmVyL2ludm9rZSddLFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICB9LFxuICAgICAgICB9XSxcbiAgICAgIH0sXG4gICAgfSk7XG4gICAgYmlsbGluZ1RhcmdldC5ub2RlLmFkZERlcGVuZGVuY3koZ2F0ZXdheSk7XG5cbiAgICBjb25zdCBwcmljaW5nVGFyZ2V0ID0gbmV3IGNkay5DZm5SZXNvdXJjZSh0aGlzLCAnUHJpY2luZ01jcFRhcmdldCcsIHtcbiAgICAgIHR5cGU6ICdBV1M6OkJlZHJvY2tBZ2VudENvcmU6OkdhdGV3YXlUYXJnZXQnLFxuICAgICAgcHJvcGVydGllczoge1xuICAgICAgICBHYXRld2F5SWRlbnRpZmllcjogZ2F0ZXdheUlkLFxuICAgICAgICBOYW1lOiAncHJpY2luZ01jcCcsXG4gICAgICAgIERlc2NyaXB0aW9uOiAnQVdTIExhYnMgUHJpY2luZyBNQ1AgU2VydmVyIG9uIEFnZW50Q29yZSBSdW50aW1lJyxcbiAgICAgICAgVGFyZ2V0Q29uZmlndXJhdGlvbjoge1xuICAgICAgICAgIE1jcDogeyBNY3BTZXJ2ZXI6IHsgRW5kcG9pbnQ6IHByb3BzLnByaWNpbmdNY3BSdW50aW1lRW5kcG9pbnQgfSB9LFxuICAgICAgICB9LFxuICAgICAgICBDcmVkZW50aWFsUHJvdmlkZXJDb25maWd1cmF0aW9uczogW3tcbiAgICAgICAgICBDcmVkZW50aWFsUHJvdmlkZXJUeXBlOiAnT0FVVEgnLFxuICAgICAgICAgIENyZWRlbnRpYWxQcm92aWRlcjoge1xuICAgICAgICAgICAgT2F1dGhDcmVkZW50aWFsUHJvdmlkZXI6IHtcbiAgICAgICAgICAgICAgUHJvdmlkZXJBcm46IG9hdXRoUHJvdmlkZXJBcm4sXG4gICAgICAgICAgICAgIFNjb3BlczogWydtY3AtcnVudGltZS1zZXJ2ZXIvaW52b2tlJ10sXG4gICAgICAgICAgICB9LFxuICAgICAgICAgIH0sXG4gICAgICAgIH1dLFxuICAgICAgfSxcbiAgICB9KTtcbiAgICBwcmljaW5nVGFyZ2V0Lm5vZGUuYWRkRGVwZW5kZW5jeShnYXRld2F5KTtcblxuICAgIGNvbnN0IGNsb3Vkd2F0Y2hNY3BUYXJnZXQgPSBuZXcgY2RrLkNmblJlc291cmNlKHRoaXMsICdDbG91ZFdhdGNoTWNwVGFyZ2V0Jywge1xuICAgICAgdHlwZTogJ0FXUzo6QmVkcm9ja0FnZW50Q29yZTo6R2F0ZXdheVRhcmdldCcsXG4gICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgIEdhdGV3YXlJZGVudGlmaWVyOiBnYXRld2F5SWQsXG4gICAgICAgIE5hbWU6ICdjbG91ZHdhdGNoTWNwJyxcbiAgICAgICAgRGVzY3JpcHRpb246ICdBV1MgTGFicyBDbG91ZFdhdGNoIE1DUCBTZXJ2ZXIgb24gQWdlbnRDb3JlIFJ1bnRpbWUnLFxuICAgICAgICBUYXJnZXRDb25maWd1cmF0aW9uOiB7XG4gICAgICAgICAgTWNwOiB7IE1jcFNlcnZlcjogeyBFbmRwb2ludDogcHJvcHMuY2xvdWR3YXRjaE1jcFJ1bnRpbWVFbmRwb2ludCB9IH0sXG4gICAgICAgIH0sXG4gICAgICAgIENyZWRlbnRpYWxQcm92aWRlckNvbmZpZ3VyYXRpb25zOiBbe1xuICAgICAgICAgIENyZWRlbnRpYWxQcm92aWRlclR5cGU6ICdPQVVUSCcsXG4gICAgICAgICAgQ3JlZGVudGlhbFByb3ZpZGVyOiB7XG4gICAgICAgICAgICBPYXV0aENyZWRlbnRpYWxQcm92aWRlcjoge1xuICAgICAgICAgICAgICBQcm92aWRlckFybjogb2F1dGhQcm92aWRlckFybixcbiAgICAgICAgICAgICAgU2NvcGVzOiBbJ21jcC1ydW50aW1lLXNlcnZlci9pbnZva2UnXSxcbiAgICAgICAgICAgIH0sXG4gICAgICAgICAgfSxcbiAgICAgICAgfV0sXG4gICAgICB9LFxuICAgIH0pO1xuICAgIGNsb3Vkd2F0Y2hNY3BUYXJnZXQubm9kZS5hZGREZXBlbmRlbmN5KGdhdGV3YXkpO1xuXG4gICAgY29uc3QgY2xvdWR0cmFpbE1jcFRhcmdldCA9IG5ldyBjZGsuQ2ZuUmVzb3VyY2UodGhpcywgJ0Nsb3VkVHJhaWxNY3BUYXJnZXQnLCB7XG4gICAgICB0eXBlOiAnQVdTOjpCZWRyb2NrQWdlbnRDb3JlOjpHYXRld2F5VGFyZ2V0JyxcbiAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgR2F0ZXdheUlkZW50aWZpZXI6IGdhdGV3YXlJZCxcbiAgICAgICAgTmFtZTogJ2Nsb3VkdHJhaWxNY3AnLFxuICAgICAgICBEZXNjcmlwdGlvbjogJ0FXUyBMYWJzIENsb3VkVHJhaWwgTUNQIFNlcnZlciBvbiBBZ2VudENvcmUgUnVudGltZScsXG4gICAgICAgIFRhcmdldENvbmZpZ3VyYXRpb246IHtcbiAgICAgICAgICBNY3A6IHsgTWNwU2VydmVyOiB7IEVuZHBvaW50OiBwcm9wcy5jbG91ZHRyYWlsTWNwUnVudGltZUVuZHBvaW50IH0gfSxcbiAgICAgICAgfSxcbiAgICAgICAgQ3JlZGVudGlhbFByb3ZpZGVyQ29uZmlndXJhdGlvbnM6IFt7XG4gICAgICAgICAgQ3JlZGVudGlhbFByb3ZpZGVyVHlwZTogJ09BVVRIJyxcbiAgICAgICAgICBDcmVkZW50aWFsUHJvdmlkZXI6IHtcbiAgICAgICAgICAgIE9hdXRoQ3JlZGVudGlhbFByb3ZpZGVyOiB7XG4gICAgICAgICAgICAgIFByb3ZpZGVyQXJuOiBvYXV0aFByb3ZpZGVyQXJuLFxuICAgICAgICAgICAgICBTY29wZXM6IFsnbWNwLXJ1bnRpbWUtc2VydmVyL2ludm9rZSddLFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICB9LFxuICAgICAgICB9XSxcbiAgICAgIH0sXG4gICAgfSk7XG4gICAgY2xvdWR0cmFpbE1jcFRhcmdldC5ub2RlLmFkZERlcGVuZGVuY3koZ2F0ZXdheSk7XG5cbiAgICBjb25zdCBpbnZlbnRvcnlNY3BUYXJnZXQgPSBuZXcgY2RrLkNmblJlc291cmNlKHRoaXMsICdJbnZlbnRvcnlNY3BUYXJnZXQnLCB7XG4gICAgICB0eXBlOiAnQVdTOjpCZWRyb2NrQWdlbnRDb3JlOjpHYXRld2F5VGFyZ2V0JyxcbiAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgR2F0ZXdheUlkZW50aWZpZXI6IGdhdGV3YXlJZCxcbiAgICAgICAgTmFtZTogJ2ludmVudG9yeU1jcCcsXG4gICAgICAgIERlc2NyaXB0aW9uOiAnSW52ZW50b3J5IE1DUCBTZXJ2ZXIgb24gQWdlbnRDb3JlIFJ1bnRpbWUnLFxuICAgICAgICBUYXJnZXRDb25maWd1cmF0aW9uOiB7XG4gICAgICAgICAgTWNwOiB7IE1jcFNlcnZlcjogeyBFbmRwb2ludDogcHJvcHMuaW52ZW50b3J5TWNwUnVudGltZUVuZHBvaW50IH0gfSxcbiAgICAgICAgfSxcbiAgICAgICAgQ3JlZGVudGlhbFByb3ZpZGVyQ29uZmlndXJhdGlvbnM6IFt7XG4gICAgICAgICAgQ3JlZGVudGlhbFByb3ZpZGVyVHlwZTogJ09BVVRIJyxcbiAgICAgICAgICBDcmVkZW50aWFsUHJvdmlkZXI6IHtcbiAgICAgICAgICAgIE9hdXRoQ3JlZGVudGlhbFByb3ZpZGVyOiB7XG4gICAgICAgICAgICAgIFByb3ZpZGVyQXJuOiBvYXV0aFByb3ZpZGVyQXJuLFxuICAgICAgICAgICAgICBTY29wZXM6IFsnbWNwLXJ1bnRpbWUtc2VydmVyL2ludm9rZSddLFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICB9LFxuICAgICAgICB9XSxcbiAgICAgIH0sXG4gICAgfSk7XG4gICAgaW52ZW50b3J5TWNwVGFyZ2V0Lm5vZGUuYWRkRGVwZW5kZW5jeShnYXRld2F5KTtcblxuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbiAgICAvLyBDZWRhciBwb2xpY2llcyAocm9sZSAtPiB0b29sLWNhdGVnb3J5IG1hcHBpbmcpXG4gICAgLy9cbiAgICAvLyBBdXRob3JpdGF0aXZlIHJvbGUtPmNhdGVnb3J5IG1vZGVsIGltcGxlbWVudGVkIGFzIHR3byBgcGVybWl0YCBzdGF0ZW1lbnRzXG4gICAgLy8gKENlZGFyIGlzIGRlbnktYnktZGVmYXVsdDsgZm9yYmlkIG92ZXJyaWRlcyBwZXJtaXQpOlxuICAgIC8vICAgKiBiaWxsaW5nICsgcHJpY2luZyAgLT4gcGVybWl0dGVkIGZvciBldmVyeSBhdXRoZW50aWNhdGVkIHVzZXIuXG4gICAgLy8gICAqIGNsb3Vkd2F0Y2ggKyBjbG91ZHRyYWlsICsgaW52ZW50b3J5IC0+IHBlcm1pdHRlZCBvbmx5IHdoZW4gdGhlXG4gICAgLy8gICAgIHZlcmlmaWVkIEpXVCBgcm9sZWAgY2xhaW0gKHN0b3JlZCBhcyBhIHByaW5jaXBhbCB0YWcpID09IFwiYWRtaW5cIi5cbiAgICAvLyAgICogZXZlcnl0aGluZyBlbHNlIChpbmNsLiBuZXdseSBhZGRlZCBjYXRlZ29yaWVzKSAtPiBkZW5pZWQgYnkgZGVmYXVsdC5cbiAgICAvL1xuICAgIC8vIENhdGVnb3J5IC0+IHRvb2wgZ3JvdXBpbmcuIEF0IHRoZSBnYXRld2F5IGVhY2ggdG9vbCBhY3Rpb24gaXNcbiAgICAvLyBgQWdlbnRDb3JlOjpBY3Rpb246OlwiPHRhcmdldE5hbWU+X19fPHRvb2xOYW1lPlwiYCAoc2VlIHRoZSBBZ2VudENvcmVcbiAgICAvLyBhdXRob3JpemF0aW9uLWZsb3cgZG9jcykuIEEgY2F0ZWdvcnkgdGhlcmVmb3JlIGNvcnJlc3BvbmRzIHRvIGEgdGFyZ2V0XG4gICAgLy8gdG9vbC1uYW1lIHByZWZpeDpcbiAgICAvLyAgIGJpbGxpbmcgLT4gYmlsbGluZ01jcF9fXywgcHJpY2luZyAtPiBwcmljaW5nTWNwX19fLFxuICAgIC8vICAgY2xvdWR3YXRjaCAtPiBjbG91ZHdhdGNoTWNwX19fLCBjbG91ZHRyYWlsIC0+IGNsb3VkdHJhaWxNY3BfX18sXG4gICAgLy8gICBpbnZlbnRvcnkgLT4gaW52ZW50b3J5TWNwX19fLlxuICAgIC8vXG4gICAgLy8gQVNTVU1QVElPTiAobXVzdCBiZSB2YWxpZGF0ZWQgYWdhaW5zdCB0aGUgbGl2ZSBBZ2VudENvcmUgQ2VkYXIgc2NoZW1hLFxuICAgIC8vIGNvdmVyZWQgYnkgdGhlIGludGVncmF0aW9uIHRlc3RzIGluIHRhc2sgOSk6IHRoZSBncm91cGluZyBpcyBleHByZXNzZWRcbiAgICAvLyBoZXJlIHZpYSBgYWN0aW9uLnRvb2xfY2F0ZWdvcnkgPT0gXCI8Y2F0ZWdvcnk+XCJgLCBtYXRjaGluZyB0aGUgZGVzaWduXG4gICAgLy8gZG9jdW1lbnQncyBwb2xpY3kgc2V0LiBUaGUgY29uY3JldGUgQ2VkYXIgc2NoZW1hIGdlbmVyYXRlZCBmcm9tIHRoZVxuICAgIC8vIGdhdGV3YXkncyB0b29scyBtYXkgaW5zdGVhZCByZXF1aXJlIGVudW1lcmF0aW5nIHRoZSBwZXItdG9vbCBhY3Rpb25cbiAgICAvLyBpZGVudGlmaWVycyBvciBtYXRjaGluZyB0aGUgYDx0YXJnZXROYW1lPl9fX2AgcHJlZml4IGRpcmVjdGx5LiBJZiB0aGVcbiAgICAvLyBsaXZlIHNjaGVtYSBkb2VzIG5vdCBleHBvc2UgYSBgdG9vbF9jYXRlZ29yeWAgYWN0aW9uIGF0dHJpYnV0ZSwgc3dpdGNoXG4gICAgLy8gdGhlc2Ugc3RhdGVtZW50cyB0byBgYWN0aW9uIGluIFtBZ2VudENvcmU6OkFjdGlvbjo6XCJiaWxsaW5nTWNwX19fLi4uXCIsIOKApl1gXG4gICAgLy8gKGVudW1lcmF0ZWQpIG9yIHRoZSBzY2hlbWEncyBkb2N1bWVudGVkIGNhdGVnb3J5IGF0dHJpYnV0ZS4gVGhlXG4gICAgLy8gcm9sZS0+Y2F0ZWdvcnkgU0VNQU5USUNTIGFib3ZlIGFyZSB0aGUgaW52YXJpYW50OyBvbmx5IHRoZSBhY3Rpb24tbWF0Y2hcbiAgICAvLyBleHByZXNzaW9uIGlzIHByb3Zpc2lvbmFsLiBWYWxpZGF0aW9uIHJ1bnMgaW4gRkFJTF9PTl9BTllfRklORElOR1Mgc28gYVxuICAgIC8vIG1hbGZvcm1lZCBwb2xpY3kgZmFpbHMgdGhlIGRlcGxveW1lbnQgbG91ZGx5IGluc3RlYWQgb2YgYmVpbmcgc2lsZW50bHlcbiAgICAvLyBhY2NlcHRlZC5cbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5cbiAgICBjb25zdCBnYXRld2F5QXJuUmVmID0gdGhpcy5nYXRld2F5QXJuO1xuXG4gICAgLy8gQWdlbnRDb3JlIGdlbmVyYXRlcyBhIENlZGFyIGFjdGlvbiBHUk9VUCBwZXIgZ2F0ZXdheSB0YXJnZXQsIG5hbWVkIGJ5IHRoZVxuICAgIC8vIHRhcmdldCBuYW1lIChlLmcuIEFnZW50Q29yZTo6QWN0aW9uOjpcImJpbGxpbmdNY3BcIikuIEVhY2ggdG9vbCBhY3Rpb25cbiAgICAvLyAoPHRhcmdldD5fX188dG9vbD4pIGlzIGEgbWVtYmVyIG9mIGl0cyB0YXJnZXQncyBncm91cCwgc28gd2UgY2FuIHNjb3BlIGFcbiAgICAvLyBwb2xpY3kgdG8gYW4gZW50aXJlIGNhdGVnb3J5IGJ5IHJlZmVyZW5jaW5nIHRoZSB0YXJnZXQgbmFtZSB3ZSBhbHJlYWR5XG4gICAgLy8ga25vdyBmcm9tIENESyDigJQgbm8gcGVyLXRvb2wgZW51bWVyYXRpb24gb3IgcnVudGltZSBkaXNjb3ZlcnkgcmVxdWlyZWQuXG4gICAgLy8gVGhlcmUgaXMgbm8gYHRvb2xfY2F0ZWdvcnlgIGF0dHJpYnV0ZTsgdGhlIHByaW9yIGRlc2lnbiBhc3N1bXB0aW9uIHdhc1xuICAgIC8vIHdyb25nIGFuZCBpcyBjb3JyZWN0ZWQgaGVyZS5cbiAgICAvL1xuICAgIC8vIFB1cmUtcGVybWl0IG1vZGVsIG92ZXIgdGhlIGZpdmUgdGFyZ2V0IGdyb3VwcyAoQ2VkYXIgaXMgZGVueS1ieS1kZWZhdWx0LFxuICAgIC8vIGZvcmJpZC1vdmVycmlkZXMtcGVybWl0KTpcbiAgICAvLyAgICogYmlsbGluZyArIHByaWNpbmcgIC0+IHBlcm1pdHRlZCBmb3IgZXZlcnkgYXV0aGVudGljYXRlZCB1c2VyO1xuICAgIC8vICAgKiBjbG91ZHdhdGNoICsgY2xvdWR0cmFpbCArIGludmVudG9yeSAtPiBwZXJtaXR0ZWQgb25seSB3aGVuIHRoZVxuICAgIC8vICAgICB2ZXJpZmllZCBKV1QgYHJvbGVgIGNsYWltIChhIHByaW5jaXBhbCB0YWcpID09IFwiYWRtaW5cIjtcbiAgICAvLyAgICogZXZlcnl0aGluZyBlbHNlIChpbmNsLiBhbnkgZnV0dXJlIHRhcmdldCBhZGRlZCBsYXRlcikgLT4gZGVuaWVkIGJ5XG4gICAgLy8gICAgIGRlZmF1bHQgZm9yIG5vbi1hZG1pbnMsIHNhdGlzZnlpbmcgdGhlIGRlZmF1bHQtZGVueSByZXF1aXJlbWVudC5cbiAgICAvLyBUaGUgc2VtYW50aWMtc2VhcmNoIC8gdG9vbHMtbGlzdCBtZXRhLW9wZXJhdGlvbnMgYXJlIE5PVCBQb2xpY3ktZ292ZXJuZWRcbiAgICAvLyB0YXJnZXRzLCBzbyB0aGlzIG1vZGVsIGRvZXMgbm90IGFmZmVjdCB0b29sIGRpc2NvdmVyeS5cblxuICAgIGNvbnN0IGFsbFVzZXJzQ2VkYXIgPSBbXG4gICAgICAncGVybWl0KCcsXG4gICAgICAnICBwcmluY2lwYWwgaXMgQWdlbnRDb3JlOjpPQXV0aFVzZXIsJyxcbiAgICAgICcgIGFjdGlvbiBpbiBbQWdlbnRDb3JlOjpBY3Rpb246OlwiYmlsbGluZ01jcFwiLCBBZ2VudENvcmU6OkFjdGlvbjo6XCJwcmljaW5nTWNwXCJdLCcsXG4gICAgICBgICByZXNvdXJjZSA9PSBBZ2VudENvcmU6OkdhdGV3YXk6OlwiJHtnYXRld2F5QXJuUmVmfVwiYCxcbiAgICAgICcpIHdoZW4geycsXG4gICAgICAnICBwcmluY2lwYWwuaGFzVGFnKFwicm9sZVwiKScsXG4gICAgICAnfTsnLFxuICAgIF0uam9pbignXFxuJyk7XG5cbiAgICBjb25zdCBhZG1pbk9ubHlDZWRhciA9IFtcbiAgICAgICdwZXJtaXQoJyxcbiAgICAgICcgIHByaW5jaXBhbCBpcyBBZ2VudENvcmU6Ok9BdXRoVXNlciwnLFxuICAgICAgJyAgYWN0aW9uIGluIFtBZ2VudENvcmU6OkFjdGlvbjo6XCJjbG91ZHdhdGNoTWNwXCIsIEFnZW50Q29yZTo6QWN0aW9uOjpcImNsb3VkdHJhaWxNY3BcIiwgQWdlbnRDb3JlOjpBY3Rpb246OlwiaW52ZW50b3J5TWNwXCJdLCcsXG4gICAgICBgICByZXNvdXJjZSA9PSBBZ2VudENvcmU6OkdhdGV3YXk6OlwiJHtnYXRld2F5QXJuUmVmfVwiYCxcbiAgICAgICcpIHdoZW4geycsXG4gICAgICAnICBwcmluY2lwYWwuaGFzVGFnKFwicm9sZVwiKSAmJicsXG4gICAgICAnICBwcmluY2lwYWwuZ2V0VGFnKFwicm9sZVwiKSA9PSBcImFkbWluXCInLFxuICAgICAgJ307JyxcbiAgICBdLmpvaW4oJ1xcbicpO1xuXG4gICAgY29uc3QgcG9saWN5RW5naW5lUG9saWNpZXMgPSBuZXcgY2RrLkN1c3RvbVJlc291cmNlKHRoaXMsICdQb2xpY3lFbmdpbmVQb2xpY2llcycsIHtcbiAgICAgIHNlcnZpY2VUb2tlbjogcG9saWN5RW5naW5lRm4uZnVuY3Rpb25Bcm4sXG4gICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgIE9wZXJhdGlvbjogJ1BPTElDSUVTJyxcbiAgICAgICAgUG9saWN5RW5naW5lSWQ6IHBvbGljeUVuZ2luZUlkLFxuICAgICAgICAvLyBWYWxpZGF0ZSBzdHJpY3RseSBhZ2FpbnN0IHRoZSBnYXRld2F5J3MgZ2VuZXJhdGVkIENlZGFyIHNjaGVtYSBzbyBhXG4gICAgICAgIC8vIG1hbGZvcm1lZCBwb2xpY3kgZmFpbHMgdGhlIGRlcGxveW1lbnQgbG91ZGx5IGluc3RlYWQgb2YgbGFuZGluZyBpbiBhXG4gICAgICAgIC8vIHNpbGVudCBhc3luYyBDUkVBVEVfRkFJTEVEIHN0YXRlLiBUaGUgY3VzdG9tLXJlc291cmNlIExhbWJkYSBwb2xsc1xuICAgICAgICAvLyBlYWNoIHBvbGljeSB0byBBQ1RJVkUgYW5kIGZhaWxzIGlmIHZhbGlkYXRpb24gZG9lcyBub3QgcGFzcy5cbiAgICAgICAgVmFsaWRhdGlvbk1vZGU6ICdGQUlMX09OX0FOWV9GSU5ESU5HUycsXG4gICAgICAgIFJlZ2lvbjogdGhpcy5yZWdpb24sXG4gICAgICAgIFN0YXRlbWVudHM6IFtcbiAgICAgICAgICB7XG4gICAgICAgICAgICAvLyBQb2xpY3kgbmFtZXMgbXVzdCBtYXRjaCBeW0EtWmEtel1bQS1aYS16MC05X10qJCAobm8gaHlwaGVucykuXG4gICAgICAgICAgICBOYW1lOiAnYWxsb3dfYmlsbGluZ19wcmljaW5nX2FsbF91c2VycycsXG4gICAgICAgICAgICBEZXNjcmlwdGlvbjogJ1Blcm1pdCBiaWxsaW5nIGFuZCBwcmljaW5nIHRvb2xzIGZvciBldmVyeSBhdXRoZW50aWNhdGVkIHVzZXIuJyxcbiAgICAgICAgICAgIFN0YXRlbWVudDogYWxsVXNlcnNDZWRhcixcbiAgICAgICAgICB9LFxuICAgICAgICAgIHtcbiAgICAgICAgICAgIE5hbWU6ICdhbGxvd19vcHNfY2F0ZWdvcmllc19hZG1pbl9vbmx5JyxcbiAgICAgICAgICAgIERlc2NyaXB0aW9uOiAnUGVybWl0IGNsb3Vkd2F0Y2gsIGNsb3VkdHJhaWwsIGFuZCBpbnZlbnRvcnkgdG9vbHMgb25seSBmb3Igcm9sZSA9PSBhZG1pbi4nLFxuICAgICAgICAgICAgU3RhdGVtZW50OiBhZG1pbk9ubHlDZWRhcixcbiAgICAgICAgICB9LFxuICAgICAgICBdLFxuICAgICAgfSxcbiAgICB9KTtcblxuICAgIC8vIFBvbGljaWVzIGFyZSB2YWxpZGF0ZWQgYWdhaW5zdCB0aGUgQ2VkYXIgc2NoZW1hIGdlbmVyYXRlZCBmcm9tIHRoZVxuICAgIC8vIGdhdGV3YXkncyB0b29scywgc28gdGhleSBtdXN0IGJlIGNyZWF0ZWQgYWZ0ZXIgdGhlIGdhdGV3YXkgYW5kIGV2ZXJ5XG4gICAgLy8gdGFyZ2V0IGV4aXN0LlxuICAgIHBvbGljeUVuZ2luZVBvbGljaWVzLm5vZGUuYWRkRGVwZW5kZW5jeShnYXRld2F5KTtcbiAgICBwb2xpY3lFbmdpbmVQb2xpY2llcy5ub2RlLmFkZERlcGVuZGVuY3koYmlsbGluZ1RhcmdldCk7XG4gICAgcG9saWN5RW5naW5lUG9saWNpZXMubm9kZS5hZGREZXBlbmRlbmN5KHByaWNpbmdUYXJnZXQpO1xuICAgIHBvbGljeUVuZ2luZVBvbGljaWVzLm5vZGUuYWRkRGVwZW5kZW5jeShjbG91ZHdhdGNoTWNwVGFyZ2V0KTtcbiAgICBwb2xpY3lFbmdpbmVQb2xpY2llcy5ub2RlLmFkZERlcGVuZGVuY3koY2xvdWR0cmFpbE1jcFRhcmdldCk7XG4gICAgcG9saWN5RW5naW5lUG9saWNpZXMubm9kZS5hZGREZXBlbmRlbmN5KGludmVudG9yeU1jcFRhcmdldCk7XG5cbiAgICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG4gICAgLy8gT3V0cHV0c1xuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cblxuICAgIG5ldyBjZGsuQ2ZuT3V0cHV0KHRoaXMsICdHYXRld2F5QXJuJywge1xuICAgICAgdmFsdWU6IHRoaXMuZ2F0ZXdheUFybixcbiAgICAgIGRlc2NyaXB0aW9uOiAnQWdlbnRDb3JlIEdhdGV3YXkgQVJOJyxcbiAgICAgIGV4cG9ydE5hbWU6IGAke3RoaXMuc3RhY2tOYW1lfS1HYXRld2F5QXJuYCxcbiAgICB9KTtcblxuICAgIG5ldyBjZGsuQ2ZuT3V0cHV0KHRoaXMsICdHYXRld2F5VXJsJywge1xuICAgICAgdmFsdWU6IHRoaXMuZ2F0ZXdheVVybCxcbiAgICAgIGRlc2NyaXB0aW9uOiAnQWdlbnRDb3JlIEdhdGV3YXkgVVJMJyxcbiAgICAgIGV4cG9ydE5hbWU6IGAke3RoaXMuc3RhY2tOYW1lfS1HYXRld2F5VXJsYCxcbiAgICB9KTtcblxuICAgIG5ldyBjZGsuQ2ZuT3V0cHV0KHRoaXMsICdQb2xpY3lFbmdpbmVBcm4nLCB7XG4gICAgICB2YWx1ZTogcG9saWN5RW5naW5lQXJuLFxuICAgICAgZGVzY3JpcHRpb246ICdBZ2VudENvcmUgUG9saWN5IEVuZ2luZSBBUk4gKENlZGFyIHJvbGUtYmFzZWQgdG9vbCBhdXRob3JpemF0aW9uKScsXG4gICAgICBleHBvcnROYW1lOiBgJHt0aGlzLnN0YWNrTmFtZX0tUG9saWN5RW5naW5lQXJuYCxcbiAgICB9KTtcblxuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbiAgICAvLyBDREstTmFnIFN1cHByZXNzaW9uc1xuICAgIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cblxuICAgIE5hZ1N1cHByZXNzaW9ucy5hZGRSZXNvdXJjZVN1cHByZXNzaW9ucyhnYXRld2F5Um9sZSwgW1xuICAgICAgeyBpZDogJ0F3c1NvbHV0aW9ucy1JQU01JywgcmVhc29uOiAnV2lsZGNhcmQgZm9yIEFnZW50Q29yZSBJZGVudGl0eSB0b2tlbiBleGNoYW5nZSBhbmQgT0F1dGggcHJvdmlkZXIgbWFuYWdlbWVudC4nIH0sXG4gICAgXSwgdHJ1ZSk7XG5cbiAgICBOYWdTdXBwcmVzc2lvbnMuYWRkUmVzb3VyY2VTdXBwcmVzc2lvbnMob2F1dGhQcm92aWRlckZuLCBbXG4gICAgICB7IGlkOiAnQXdzU29sdXRpb25zLUlBTTUnLCByZWFzb246ICdXaWxkY2FyZCByZXF1aXJlZCBmb3IgQWdlbnRDb3JlIElkZW50aXR5IHRva2VuIHZhdWx0IGNyZWF0aW9uIGFuZCBiZWRyb2NrLWFnZW50Y29yZS1pZGVudGl0eSBzZWNyZXRzIG5hbWVzcGFjZS4nIH0sXG4gICAgXSwgdHJ1ZSk7XG5cbiAgICBOYWdTdXBwcmVzc2lvbnMuYWRkUmVzb3VyY2VTdXBwcmVzc2lvbnMocG9saWN5RW5naW5lRm4sIFtcbiAgICAgIHsgaWQ6ICdBd3NTb2x1dGlvbnMtSUFNNScsIHJlYXNvbjogJ1dpbGRjYXJkIHJlcXVpcmVkIGZvciBBZ2VudENvcmUgUG9saWN5IGVuZ2luZS9wb2xpY3kgbWFuYWdlbWVudCAoQ3JlYXRlUG9saWN5RW5naW5lL0NyZWF0ZVBvbGljeSBvcGVyYXRlIG9uIHJlc291cmNlcyBjcmVhdGVkIGF0IGRlcGxveSB0aW1lKS4nIH0sXG4gICAgXSwgdHJ1ZSk7XG5cbiAgICBOYWdTdXBwcmVzc2lvbnMuYWRkU3RhY2tTdXBwcmVzc2lvbnModGhpcywgW1xuICAgICAgeyBpZDogJ0F3c1NvbHV0aW9ucy1JQU00JywgcmVhc29uOiAnQVdTTGFtYmRhQmFzaWNFeGVjdXRpb25Sb2xlIGlzIEFXUyBiZXN0IHByYWN0aWNlLicsIGFwcGxpZXNUbzogWydQb2xpY3k6OmFybjo8QVdTOjpQYXJ0aXRpb24+OmlhbTo6YXdzOnBvbGljeS9zZXJ2aWNlLXJvbGUvQVdTTGFtYmRhQmFzaWNFeGVjdXRpb25Sb2xlJ10gfSxcbiAgICAgIHsgaWQ6ICdBd3NTb2x1dGlvbnMtSUFNNScsIHJlYXNvbjogJ1dpbGRjYXJkIGZvciBBZ2VudENvcmUgSWRlbnRpdHkgdG9rZW4gZXhjaGFuZ2UsIE9BdXRoIGNyZWRlbnRpYWwgcHJvdmlkZXIgbWFuYWdlbWVudC4nLCBhcHBsaWVzVG86IFsnUmVzb3VyY2U6OionXSB9LFxuICAgICAgeyBpZDogJ0F3c1NvbHV0aW9ucy1MMScsIHJlYXNvbjogJ0xhbWJkYSBydW50aW1lIHZlcnNpb24gbWFuYWdlZCBieSBDREsuJyB9LFxuICAgIF0pO1xuICB9XG59XG4iXX0=