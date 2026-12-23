package dev.sunbirdrc.registry.service.impl;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.typesafe.config.Config;
import com.typesafe.config.ConfigFactory;
import dev.sunbirdrc.pojos.ComponentHealthInfo;
import dev.sunbirdrc.pojos.HealthCheckResponse;
import dev.sunbirdrc.pojos.HealthIndicator;
import dev.sunbirdrc.registry.authorization.SchemaAuthFilter;
import dev.sunbirdrc.registry.config.GenericConfiguration;
import dev.sunbirdrc.registry.dao.IRegistryDao;
import dev.sunbirdrc.registry.dao.VertexReader;
import dev.sunbirdrc.registry.dao.VertexWriter;
import dev.sunbirdrc.registry.entities.SchemaStatus;
import dev.sunbirdrc.registry.exception.RecordSavedWithoutCredentialException;
import dev.sunbirdrc.registry.exception.SignatureException;
import dev.sunbirdrc.registry.helper.SignatureHelper;
import dev.sunbirdrc.registry.middleware.util.Constants;
import dev.sunbirdrc.registry.middleware.util.JSONUtil;
import dev.sunbirdrc.registry.middleware.util.OSSystemFields;
import dev.sunbirdrc.registry.model.DBConnectionInfo;
import dev.sunbirdrc.registry.model.DBConnectionInfoMgr;
import dev.sunbirdrc.registry.model.event.Event;
import dev.sunbirdrc.registry.service.*;
import dev.sunbirdrc.registry.sink.DBProviderFactory;
import dev.sunbirdrc.registry.sink.DatabaseProvider;
import dev.sunbirdrc.registry.sink.shard.Shard;
import dev.sunbirdrc.registry.sink.shard.ShardManager;
import dev.sunbirdrc.registry.util.*;
import dev.sunbirdrc.validators.IValidate;
import dev.sunbirdrc.validators.json.jsonschema.JsonValidationServiceImpl;
import org.apache.commons.io.IOUtils;
import org.apache.tinkerpop.gremlin.structure.Graph;
import org.apache.tinkerpop.gremlin.structure.Vertex;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.ExpectedException;
import org.junit.runner.RunWith;
import org.mockito.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.junit4.SpringRunner;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.client.RestTemplate;
import org.sunbird.akka.core.SunbirdActorFactory;

import java.io.IOException;
import java.nio.charset.Charset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static dev.sunbirdrc.registry.Constants.Schema;
import static dev.sunbirdrc.registry.Constants.SchemaName;
import static org.junit.Assert.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

@RunWith(SpringRunner.class)
@SpringBootTest(classes = {DefinitionsManager.class, ObjectMapper.class, DBProviderFactory.class, DBConnectionInfoMgr.class, DBConnectionInfo.class,  OSResourceLoader.class})
@ActiveProfiles(Constants.TEST_ENVIRONMENT)
public class RegistryServiceImplTest {
	@Value("${registry.schema.url}")
	private String schemaUrl;
	private String validationType = "json";
	@Value("${registry.expandReference}")
	private boolean expandReferenceObj;

	public Constants.SchemaType getValidationType() throws IllegalArgumentException {
		String validationMechanism = validationType.toUpperCase();
		Constants.SchemaType st = Constants.SchemaType.valueOf(validationMechanism);

		return st;
	}

	private static final String TRAINING_CERTIFICATE = "TrainingCertificate";
	private static final String VALID_JSONLD = "school.jsonld";
	private static final String VALIDNEW_JSONLD = "school1.jsonld";
	private static final String CONTEXT_CONSTANT = "sample:";
	private static final String VALID_TEST_INPUT_JSON = "teacher-valid.json";
	@Rule
	public ExpectedException expectedEx = ExpectedException.none();
	private boolean isInitialized = false;
	@Value("${registry.context.base}")
	private String registryContextBase;
	@InjectMocks
	@Qualifier("sync")
	@Spy
	private RegistryServiceImpl registryService;

	@Mock
	private ShardManager shardManager;

	@Mock
	private IValidate validator;

	@Autowired
	private DBConnectionInfoMgr dbConnectionInfoMgr;

	@Mock
	private RestTemplate mockRestTemplate;
	@Mock
	private EncryptionServiceImpl encryptionService;
	@Mock
	private SignatureV1ServiceImpl signatureService;

	@Mock
	private HealthIndicator healthIndicator;

	@Mock
	private IEventService eventService;
	@Mock
	private EntityTransformer entityTransformer;

	private DatabaseProvider mockDatabaseProvider;

	private IRegistryDao registryDao;
	@InjectMocks
	private HealthCheckService healthCheckService;

	@Autowired
	private DBProviderFactory dbProviderFactory;

	@Autowired
	private ObjectMapper objectMapper = new ObjectMapper();

	@Mock
	private OSSystemFieldsHelper systemFieldsHelper;


	private Graph graph;

	@Autowired
	private DefinitionsManager definitionsManager;

	@Mock
	private Shard shard;

	private final SchemaService schemaService = new SchemaService();

	@Mock
	private JsonValidationServiceImpl jsonValidationService;
	@Mock
	private IAuditService auditService;

	@Mock
	private SchemaAuthFilter schemaAuthFilter;

	@Mock
	private EntityParenter entityParenter;

	public void setup() throws IOException {
		MockitoAnnotations.initMocks(this);
		ReflectionTestUtils.setField(encryptionService, "encryptionServiceHealthCheckUri", "encHealthCheckUri");
		ReflectionTestUtils.setField(encryptionService, "decryptionUri", "decryptionUri");
		ReflectionTestUtils.setField(encryptionService, "encryptionUri", "encryptionUri");
		ReflectionTestUtils.setField(signatureService, "healthCheckURL", "healthCheckURL");
		ReflectionTestUtils.setField(registryService, "definitionsManager", definitionsManager);
		ReflectionTestUtils.setField(schemaService, "definitionsManager", definitionsManager);
		ReflectionTestUtils.setField(schemaService, "validator", jsonValidationService);
		ReflectionTestUtils.setField(schemaService, "schemaAuthFilter", schemaAuthFilter);
		ReflectionTestUtils.setField(registryService, "schemaService", schemaService);
		ReflectionTestUtils.setField(registryService, "objectMapper", objectMapper);
		ReflectionTestUtils.setField(registryService, "eventService", eventService);
		ReflectionTestUtils.setField(registryService, "entityTransformer", entityTransformer);
		ReflectionTestUtils.setField(registryService, "isEventsEnabled", true);
	}

	@Before
	public void initialize() throws IOException {
		Config config = ConfigFactory.parseResources("sunbirdrc-actors.conf");

		SunbirdActorFactory sunbirdActorFactory = new SunbirdActorFactory(config, "dev.sunbirdrc.actors");
		sunbirdActorFactory.init("sunbirdrc-actors");
		dbConnectionInfoMgr.setUuidPropertyName("osid");
		mockDatabaseProvider = dbProviderFactory.getInstance(null);
		graph = mockDatabaseProvider.getOSGraph().getGraphStore();
		populateGraph();
		setup();
	}

	private void populateGraph() {
		VertexWriter vertexWriter = new VertexWriter(graph, mockDatabaseProvider, "osid");
		Vertex v1 = vertexWriter.createVertex("Teacher");
		v1.property("serialNum", 1);
		v1.property("teacherName", "marko");
		Vertex v2 = vertexWriter.createVertex("Teacher");
		v2.property("serialNum", 2);
		v2.property("teacherName", "vedas");
		Vertex v3 = vertexWriter.createVertex("Teacher");
		v3.property("serialNum", 3);
		v3.property("teacherName", "jas");

	}



	@Test
	public void test_health_check_up_scenario() throws Exception {
		when(encryptionService.getHealthInfo()).thenReturn(new ComponentHealthInfo(Constants.SUNBIRD_ENCRYPTION_SERVICE_NAME, true));
		mockDatabaseProvider = mock(DatabaseProvider.class);
		when(mockDatabaseProvider.getHealthInfo()).thenReturn(new ComponentHealthInfo(Constants.SUNBIRDRC_DATABASE_NAME, true));
		ReflectionTestUtils.setField(healthCheckService, "healthIndicators", Arrays.asList(encryptionService, mockDatabaseProvider));
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		when(shardManager.getDefaultShard()).thenReturn(shard);
		when(signatureService.getHealthInfo()).thenReturn(new ComponentHealthInfo(Constants.SUNBIRD_SIGNATURE_SERVICE_NAME, true));
		HealthCheckResponse response = healthCheckService.health(shardManager.getDefaultShard());
		assertTrue(response.isHealthy());
		response.getChecks().forEach(ch -> assertTrue(ch.isHealthy()));
	}

	@Test
	public void test_health_check_down_scenario() throws Exception {
		mockDatabaseProvider = mock(DatabaseProvider.class);
		when(signatureService.getHealthInfo()).thenReturn(new ComponentHealthInfo(Constants.SUNBIRD_SIGNATURE_SERVICE_NAME, true));
		when(encryptionService.getHealthInfo()).thenReturn(new ComponentHealthInfo(Constants.SUNBIRD_ENCRYPTION_SERVICE_NAME, false));
		when(mockDatabaseProvider.getHealthInfo()).thenReturn(new ComponentHealthInfo(Constants.SUNBIRDRC_DATABASE_NAME, true));
		ReflectionTestUtils.setField(healthCheckService, "healthIndicators", Arrays.asList(signatureService, encryptionService, mockDatabaseProvider));
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		when(shardManager.getDefaultShard()).thenReturn(shard);
		when(signatureService.getHealthInfo()).thenReturn(new ComponentHealthInfo(Constants.SUNBIRD_SIGNATURE_SERVICE_NAME, true));

		HealthCheckResponse response = healthCheckService.health(shardManager.getDefaultShard());
		System.out.println(response.toString());

		assertFalse(response.isHealthy());
		response.getChecks().forEach(ch -> {
			if (ch.getName().equalsIgnoreCase(Constants.SUNBIRD_ENCRYPTION_SERVICE_NAME)) {
				assertFalse(ch.isHealthy());
			} else if (ch.getName().equalsIgnoreCase(Constants.SUNBIRD_SIGNATURE_SERVICE_NAME)) {
				assertTrue(ch.isHealthy());
			} else {
				assertTrue(ch.isHealthy());
			}
		});
	}

	@Test
	public void shouldAddSchemaToDefinitionManager() throws Exception {
		int previousSize = definitionsManager.getAllKnownDefinitions().size();
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Student.json"), Charset.defaultCharset());
		ObjectNode schemaNode = JsonNodeFactory.instance.objectNode();
		ObjectNode object = JsonNodeFactory.instance.objectNode();
		object.put(Schema.toLowerCase(), schema);
		object.put("status", SchemaStatus.PUBLISHED.toString());
		schemaNode.set(Schema, object);
		doNothing().when(entityParenter).ensureKnownParenter(any(), any(), any(), any());
		registryService.addEntity(shard, "", schemaNode, true);
		assertEquals(previousSize + 1, definitionsManager.getAllKnownDefinitions().size());
	}

	@Test
	public void shouldNotAddSchemaToDefinitionManagerForDraftStatus() throws Exception {
		int previousSize = definitionsManager.getAllKnownDefinitions().size();
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Student.json"), Charset.defaultCharset());
		ObjectNode schemaNode = JsonNodeFactory.instance.objectNode();
		ObjectNode object = JsonNodeFactory.instance.objectNode();
		object.put(Schema.toLowerCase(), schema);
		schemaNode.set(Schema, object);
		assertNull(schemaNode.get("status"));
		registryService.addEntity(shard, "", schemaNode, true);
		assertNotNull(schemaNode.get(Schema).get("status"));
		assertEquals(previousSize, definitionsManager.getAllKnownDefinitions().size());
	}

	@Test
	public void shouldStoreOnlyPublicFieldsInES() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Student.json"), Charset.defaultCharset());
		definitionsManager.appendNewDefinition(JsonNodeFactory.instance.textNode(schema));
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		ObjectNode inputJson = JsonNodeFactory.instance.objectNode();
		inputJson.set("Student", objectMapper.readTree("{\n" +
				"  \"name\": \"t\",\n" +
				"  \"identityDetails\": {\n" +
				"    \"dob\": \"10-10-1995\"\n" +
				"  },\n" +
				"  \"contactDetails\": {\n" +
				"    \"email\": \"test@mail.com\"\n" +
				"  }\n" +
				"}"));
		registryService.addEntity(shard, "", inputJson, true);
		ArgumentCaptor<JsonNode> esNodeCaptor = ArgumentCaptor.forClass(JsonNode.class);
		verify(registryService, times(1)).callESActors(esNodeCaptor.capture(),any(),any(),any(),any());
		esNodeCaptor.getValue();
		System.out.println(esNodeCaptor);
		JsonNode output = esNodeCaptor.getValue().get("Student");
		assertFalse(output.get("identityDetails").has("dob"));
		assertFalse(output.get("contactDetails").has("email"));
		assertTrue(output.has("name"));
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	private DatabaseProvider signingProvider;

	private SignatureHelper prepareSigningOfTrainingCertificate(String schema) {
		definitionsManager.appendNewDefinition(JsonNodeFactory.instance.textNode(schema));
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "commitEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		ReflectionTestUtils.setField(registryService, "signatureEnabled", true);
		SignatureHelper signatureHelper = mock(SignatureHelper.class);
		ReflectionTestUtils.setField(registryService, "signatureHelper", signatureHelper);
		signingProvider = spy(mockDatabaseProvider);
		when(shard.getDatabaseProvider()).thenReturn(signingProvider);
		return signatureHelper;
	}

	private long commitsSoFar() {
		return mockingDetails(signingProvider).getInvocations().stream()
				.filter(invocation -> invocation.getMethod().getName().equals("commitTransaction")).count();
	}

	private ObjectNode trainingCertificateInput() throws IOException {
		ObjectNode inputJson = JsonNodeFactory.instance.objectNode();
		inputJson.set("TrainingCertificate", objectMapper.readTree("{\"name\": \"Test Person\", \"contact\": \"t@example.org\"}"));
		return inputJson;
	}

	@Test
	public void shouldSignNewEntityAfterItIsWrittenWithItsOsid() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("TrainingCertificateV2.json"), Charset.defaultCharset());
		SignatureHelper signatureHelper = prepareSigningOfTrainingCertificate(schema);
		List<String> signedOsids = new ArrayList<>();
		List<Boolean> writtenWhenSigned = new ArrayList<>();
		List<Long> commitsWhenSigned = new ArrayList<>();
		when(signatureHelper.sign(any())).thenAnswer(invocation -> {
			Map<String, Object> request = invocation.getArgument(0);
			String osid = ((JsonNode) request.get("data")).path("osid").asText();
			signedOsids.add(osid);
			writtenWhenSigned.add(graph.traversal().V().has("osid", osid).hasNext());
			commitsWhenSigned.add(commitsSoFar());
			return JsonNodeFactory.instance.objectNode().put("id", "did:credential:1");
		});

		String osid = registryService.addEntity(shard, "", trainingCertificateInput(), false);

		assertEquals(Collections.singletonList(osid), signedOsids);
		assertEquals(Collections.singletonList(true), writtenWhenSigned);
		// The write is committed before signing starts; linking the credential commits once more.
		assertEquals(Collections.singletonList(1L), commitsWhenSigned);
		assertEquals(2L, commitsSoFar());
		String credentialProperty = OSSystemFields.credentials.getCredentialPropertyName(GenericConfiguration.getSignatureProvider());
		assertTrue(graph.traversal().V().has("osid", osid).next().property(credentialProperty).isPresent());
		ArgumentCaptor<JsonNode> esNodeCaptor = ArgumentCaptor.forClass(JsonNode.class);
		verify(registryService, times(1)).callESActors(esNodeCaptor.capture(), any(), any(), any(), any());
		assertTrue(esNodeCaptor.getValue().get("TrainingCertificate").has(credentialProperty));
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	@Test
	public void shouldSignPlaintextOfNewEntityWhenEncryptionIsEnabled() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("TrainingCertificateV2.json"), Charset.defaultCharset());
		SignatureHelper signatureHelper = prepareSigningOfTrainingCertificate(schema);
		ReflectionTestUtils.setField(registryService, "encryptionEnabled", true);
		EncryptionHelper encryptionHelper = mock(EncryptionHelper.class);
		ReflectionTestUtils.setField(registryService, "encryptionHelper", encryptionHelper);
		// Like the real helper, changes the node it is given.
		when(encryptionHelper.getEncryptedJson(any())).thenAnswer(invocation -> {
			JsonNode node = invocation.getArgument(0);
			((ObjectNode) node.get("TrainingCertificate")).put("name", "ENCRYPTED");
			return node;
		});
		List<String> signedNames = new ArrayList<>();
		when(signatureHelper.sign(any())).thenAnswer(invocation -> {
			Map<String, Object> request = invocation.getArgument(0);
			signedNames.add(((JsonNode) request.get("data")).path("name").asText());
			return JsonNodeFactory.instance.objectNode().put("id", "did:credential:1");
		});

		String osid = registryService.addEntity(shard, "", trainingCertificateInput(), false);

		assertEquals(Collections.singletonList("Test Person"), signedNames);
		assertEquals("ENCRYPTED", graph.traversal().V().has("osid", osid).next().value("name"));
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	@Test
	public void shouldKeepRecordWithoutCredentialAndReportItWhenSigningFails() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("TrainingCertificateV2.json"), Charset.defaultCharset());
		SignatureHelper signatureHelper = prepareSigningOfTrainingCertificate(schema);
		when(signatureHelper.sign(any())).thenThrow(new SignatureException.CreationException("signing failed"));

		try {
			registryService.addEntity(shard, "", trainingCertificateInput(), false);
			fail("Expected the caller to be told that the record has no credential");
		} catch (RecordSavedWithoutCredentialException expected) {
			assertTrue(expected.getCause() instanceof SignatureException.CreationException);
			assertTrue(expected.getMessage().contains(expected.getEntityId()));
			Vertex saved = graph.traversal().V().has("osid", expected.getEntityId()).next();
			String credentialProperty = OSSystemFields.credentials.getCredentialPropertyName(GenericConfiguration.getSignatureProvider());
			assertFalse(saved.property(credentialProperty).isPresent());
			// The record is saved, so it is indexed like any other record.
			verify(registryService, times(1)).callESActors(any(), any(), any(), any(), any());
		} finally {
			definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
		}
	}

	@Test
	public void shouldRevokeCredentialWhenItCannotBeLinkedToTheRecord() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("TrainingCertificateV2.json"), Charset.defaultCharset());
		SignatureHelper signatureHelper = prepareSigningOfTrainingCertificate(schema);
		when(signatureHelper.sign(any())).thenAnswer(invocation -> {
			Map<String, Object> request = invocation.getArgument(0);
			// The record vanishes while it is being signed, so the credential has nothing to be linked to.
			graph.traversal().V().has("osid", ((JsonNode) request.get("data")).path("osid").asText()).drop().iterate();
			return JsonNodeFactory.instance.objectNode().put("id", "did:credential:1");
		});

		try {
			registryService.addEntity(shard, "", trainingCertificateInput(), false);
			fail("Expected the caller to be told that the record has no credential");
		} catch (RecordSavedWithoutCredentialException expected) {
			verify(signatureHelper, times(1)).revoke(eq("TrainingCertificate"), isNull(), anyString());
		} finally {
			definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
		}
	}

	@Test
	public void shouldNotRemoveAnyFieldsInAdd() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Teacher.json"), Charset.defaultCharset());
		definitionsManager.appendNewDefinition(JsonNodeFactory.instance.textNode(schema));
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		ObjectNode inputJson = JsonNodeFactory.instance.objectNode();
		inputJson.set("Teacher", objectMapper.readTree("{\n" +
				"  \"fullName\": \"abc\",\n" +
				"  \"gender\": \"male\",\n" +
				"  \"dob\": \"10-10-1995\"\n" +
				"}"));
		Event event = mock(Event.class);
		when(eventService.createTelemetryObject(anyString(), anyString(), anyString(), anyString(), anyString(), any())).thenReturn(event);
		registryService.addEntity(shard, "", inputJson, true);
		ArgumentCaptor<JsonNode> esNodeCaptor = ArgumentCaptor.forClass(JsonNode.class);
		verify(registryService, times(1)).callESActors(esNodeCaptor.capture(),any(),any(),any(),any());
		verify(eventService, times(1)).pushEvents(event);
		esNodeCaptor.getValue();
		System.out.println(esNodeCaptor);
		JsonNode output = esNodeCaptor.getValue().get("Teacher");
		assertTrue(output.has("dob"));
		assertTrue(output.has("gender"));
		assertTrue(output.has("fullName"));
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	@Test
	public void shouldUpdateArrayFieldsInEntity() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Institute.json"), Charset.defaultCharset());
		definitionsManager.appendNewDefinition(JsonNodeFactory.instance.textNode(schema));
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		String instituteOsid = addInstituteToGraph();
		ReadConfigurator readConfigurator = ReadConfiguratorFactory.getForUpdateValidation();
		VertexReader vertexReader = new VertexReader(mockDatabaseProvider, graph, readConfigurator, "osid", definitionsManager, true );
		JsonNode instituteNode = vertexReader.read("Institute", instituteOsid);
		ObjectNode affiliationNode = (ObjectNode) instituteNode.get("Institute").get("affiliation").get(0);
		ArrayNode arrayNode = JsonNodeFactory.instance.arrayNode();
		arrayNode.add("Class XII");
		affiliationNode.set("classes", arrayNode);
		when(shard.getShardLabel()).thenReturn("");
		Event event = mock(Event.class);
		when(eventService.createTelemetryObject(anyString(), anyString(), anyString(), anyString(), anyString(), any())).thenReturn(event);
		registryService.updateEntity(shard, "", instituteOsid, String.valueOf(instituteNode),false);
		verify(eventService, times(1)).pushEvents(event);
		ArgumentCaptor<JsonNode> esNodeCaptor = ArgumentCaptor.forClass(JsonNode.class);
		verify(registryService, times(1)).callESActors(esNodeCaptor.capture(),any(),any(),any(),any());
		esNodeCaptor.getValue();
		System.out.println(esNodeCaptor);
		JsonNode output = esNodeCaptor.getValue().get("Institute").get("affiliation").get(0).get("classes");
		assertTrue(output.get(0).textValue().equals("Class XII"));
		assertEquals(1, output.size());
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	@Test
	public void shouldUpdateTextFieldsInEntity() throws Exception {
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Institute.json"), Charset.defaultCharset());
		definitionsManager.appendNewDefinition(JsonNodeFactory.instance.textNode(schema));
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		String instituteOsid = addInstituteToGraph();
		ReadConfigurator readConfigurator = ReadConfiguratorFactory.getForUpdateValidation();
		VertexReader vertexReader = new VertexReader(mockDatabaseProvider, graph, readConfigurator, "osid", definitionsManager, true);
		JsonNode instituteNode = vertexReader.read("Institute", instituteOsid);
		((ObjectNode)instituteNode.get("Institute")).set("instituteName", JsonNodeFactory.instance.textNode("Holy Cross"));
		when(shard.getShardLabel()).thenReturn("");
		Event event = mock(Event.class);
		when(eventService.createTelemetryObject(anyString(), anyString(), anyString(), anyString(), anyString(), any())).thenReturn(event);
		registryService.updateEntity(shard, "", instituteOsid, String.valueOf(instituteNode),false);
		verify(eventService, times(1)).pushEvents(event);
		ArgumentCaptor<JsonNode> esNodeCaptor = ArgumentCaptor.forClass(JsonNode.class);
		verify(registryService, times(1)).callESActors(esNodeCaptor.capture(),any(),any(),any(),any());
		esNodeCaptor.getValue();
		System.out.println(esNodeCaptor);
		JsonNode output = esNodeCaptor.getValue().get("Institute").get("instituteName");
		assertTrue(output.textValue().equals("Holy Cross"));
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	@Test
	public void shouldUpdateOnlyPublicFieldsInES() throws Exception {

		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Student.json"), Charset.defaultCharset());
		definitionsManager.appendNewDefinition(JsonNodeFactory.instance.textNode(schema));
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		ObjectNode inputJson = JsonNodeFactory.instance.objectNode();
		String studentOsid = addStudentToGraph();
		inputJson.set("Student", objectMapper.readTree("{\n" +
				"  \"osid\": \"" + studentOsid + "\"," +
				"  \"name\": \"t\",\n" +
				"  \"identityDetails\": {\n" +
				"    \"dob\": \"10-10-1995\"\n" +
				"  },\n" +
				"  \"contactDetails\": {\n" +
				"    \"email\": \"test@mail.com\"\n" +
				"  }\n" +
				"}"));
		when(shard.getShardLabel()).thenReturn("");
		Event event = mock(Event.class);
		when(eventService.createTelemetryObject(anyString(), anyString(), anyString(), anyString(), anyString(), any())).thenReturn(event);
		registryService.updateEntity(shard, "", studentOsid, String.valueOf(inputJson), false);
		ArgumentCaptor<JsonNode> esNodeCaptor = ArgumentCaptor.forClass(JsonNode.class);
		verify(eventService, times(1)).pushEvents(event);
		verify(registryService, times(1)).callESActors(esNodeCaptor.capture(),any(),any(),any(),any());
		esNodeCaptor.getValue();
		System.out.println(esNodeCaptor);
		JsonNode output = esNodeCaptor.getValue().get("Student");
		assertFalse(output.get("identityDetails").has("dob"));
		assertFalse(output.get("contactDetails").has("email"));
		assertTrue(output.has("name"));
		assertEquals("t", output.get("name").asText());
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	@Test
	public void shouldNotRemoveAnyFieldsInUpdate() throws Exception {

		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("Teacher.json"), Charset.defaultCharset());
		definitionsManager.appendNewDefinition(JsonNodeFactory.instance.textNode(schema));
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		ObjectNode inputJson = JsonNodeFactory.instance.objectNode();
		String studentOsid = addTeacherToGraph();
		inputJson.set("Teacher", objectMapper.readTree("{\n" +
				"  \"osid\": \"" + studentOsid + "\"," +
				"  \"gender\": \"male\",\n" +
				"  \"dob\": \"10-10-1995\"\n" +
				"}"));
		when(shard.getShardLabel()).thenReturn("");
		Event event = mock(Event.class);
		when(eventService.createTelemetryObject(anyString(), anyString(), anyString(), anyString(), anyString(), any())).thenReturn(event);
		registryService.updateEntity(shard, "", studentOsid, String.valueOf(inputJson), false);
		verify(eventService, times(1)).pushEvents(event);
		ArgumentCaptor<JsonNode> esNodeCaptor = ArgumentCaptor.forClass(JsonNode.class);
		verify(registryService, times(1)).callESActors(esNodeCaptor.capture(),any(),any(),any(),any());
		esNodeCaptor.getValue();
		System.out.println(esNodeCaptor);
		JsonNode output = esNodeCaptor.getValue().get("Teacher");
		assertTrue(output.has("dob"));
		assertTrue(output.has("gender"));
		assertTrue(output.has("fullName"));
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}

	@Test
	public void shouldTestVertexWriter() throws Exception {
		String v1 = addStudentToGraph();
		ReadConfigurator readConfigurator = ReadConfiguratorFactory.getForUpdateValidation();
		VertexReader vertexReader = new VertexReader(mockDatabaseProvider, graph, readConfigurator, "osid", definitionsManager, expandReferenceObj);
		JsonNode student = vertexReader.read("Student", v1);
		assertNotNull(student);
	}

	private String addStudentToGraph() throws JsonProcessingException {
		VertexWriter vertexWriter = new VertexWriter(graph, mockDatabaseProvider, "osid");
		return vertexWriter.writeNodeEntity(objectMapper.readTree("{\"Student\":  {\n" +
				"  \"name\": \"abc\"\n" +
				"}}"));
	}

	private String addInstituteToGraph() throws JsonProcessingException {
		VertexWriter vertexWriter = new VertexWriter(graph, mockDatabaseProvider, "osid");
		return vertexWriter.writeNodeEntity(objectMapper.readTree("{\"Institute\": {\n" +
				"  \"instituteName\": \"Don bosco\",\n" +
				"  \"email\": \"admin@gmail.com\",\n" +
				"  \"contactNumber\": \"1234\",\n" +
				" \"affiliation\": [{\n" +
				" \"medium\": \"English\"," +
				" \"board\": \"cbse\"," +
				" \"affiliationNumber\": \"123\"," +
				" \"grantYear\": \"2000\"," +
				" \"expiryYear\": \"2030\"," +
				" \"classes\": [\"Class XII\", \"Class X\"]" +
				"}]" +
				"}}"));
	}

	private String addTeacherToGraph() throws JsonProcessingException {
		VertexWriter vertexWriter = new VertexWriter(graph, mockDatabaseProvider, "osid");
		return vertexWriter.writeNodeEntity(objectMapper.readTree("{\"Teacher\":  {\n" +
				"  \"fullName\": \"abc\"\n" +
				"}}"));
	}

	@Test
	public void shouldNotAddDuplicateSchemaToDefinitionManager() throws Exception {
		ReflectionTestUtils.setField(registryService, "persistenceEnabled", true);
		ReflectionTestUtils.setField(registryService, "uuidPropertyName", "osid");
		ReflectionTestUtils.setField(registryService, "searchProvider", "dev.sunbirdrc.registry.service.ElasticSearchService");
		when(shard.getDatabaseProvider()).thenReturn(mockDatabaseProvider);
		int existingDefinitions = definitionsManager.getAllKnownDefinitions().size();
		String schema = IOUtils.toString(this.getClass().getClassLoader().getResourceAsStream("TrainingCertificate.json"), Charset.defaultCharset());
		ObjectNode schemaNode = JsonNodeFactory.instance.objectNode();
		ObjectNode object = JsonNodeFactory.instance.objectNode();
		object.put(Schema.toLowerCase(), schema);
		object.put(SchemaName, "TrainingCertificate");
		object.put("status", SchemaStatus.PUBLISHED.toString());
		schemaNode.set(Schema, object);
		Event event = mock(Event.class);
		when(eventService.createTelemetryObject(anyString(), anyString(), anyString(), anyString(), anyString(), any())).thenReturn(event);
		doNothing().when(entityParenter).ensureKnownParenter(any(), any(), any(), any());
		registryService.addEntity(shard, "", schemaNode, true);
		verify(eventService, times(1)).pushEvents(event);
		assertEquals(existingDefinitions+1, definitionsManager.getAllKnownDefinitions().size());
		ObjectNode schemaObjectNode = (ObjectNode) objectMapper.readTree(schema);
		((ObjectNode)schemaObjectNode.get("definitions").get("TrainingCertificate").get("properties")).remove("date");
		((ObjectNode)schemaObjectNode.get("definitions").get("TrainingCertificate").get("properties")).remove("note");
		object.put(Schema.toLowerCase(), objectMapper.writeValueAsString(schemaObjectNode));
		try {
			registryService.addEntity(shard, "", schemaNode, true);
		} catch (Exception e) {
			assertEquals("Duplicate Error: Schema \"TrainingCertificate\" already exists", e.getMessage());
		}


		assertEquals(5, JSONUtil.convertStringJsonNode(definitionsManager.getDefinition("TrainingCertificate").getContent()).get("definitions").get("TrainingCertificate").get("properties").size());
		definitionsManager.removeDefinition(JsonNodeFactory.instance.textNode(schema));
	}
}
